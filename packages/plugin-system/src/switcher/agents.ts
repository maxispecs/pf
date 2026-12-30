import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from '@pulpfixer/kit/exec';
import { CHAT_ID, requestFromUserText, transcriptDirs } from '@pulpfixer/kit/chats';

/**
 * What the switcher shows under each project: are agents running in that window, and the latest agent added.
 * Read from the transcripts Cursor keeps at `~/.cursor/projects/<folder-slug>/agent-transcripts/<id>/<id>.jsonl`
 * (one JSON event per line, a finished turn ends with `{"type":"turn_ended","status":...}`), the same files and
 * rules the Background Tone extension reads for its Repo Identity card (`ext-pulpfixer-vscode/src/agentRuns.ts`, which
 * cannot import kit). Read only; only the first request and the last line of a chat are looked at.
 *
 * A transcript is not always written while a turn runs (a chat's first turn has none yet, a long turn may write
 * only at its end), so "running" also looks at the chat's record in Cursor's state database (`unfinishedRunAt` is
 * set while a run is unfinished and cleared when it ends). That is a heuristic, not a Cursor API: a run that was
 * killed leaves it set, so it counts only for `UNFINISHED_MAX_MS`, and a chat that finished after it began does not count.
 */

export type AgentStatus = 'running' | 'success' | 'error' | 'stopped';

export interface LatestAgent {
  /** The chat's tab title in Cursor when known, else its first request (whitespace collapsed, cut). */
  title: string;
  status: AgentStatus;
  /** Last activity (transcript modified time), epoch ms. */
  updatedAt: number;
}

export interface AgentsInfo {
  /** Chats being written right now. */
  running: number;
  /** The chat added last (newest transcript), or null when the project has none. */
  latest: LatestAgent | null;
}

export const NO_AGENTS: AgentsInfo = { running: 0, latest: null };

const HEAD_BYTES = 64 * 1024;
const TAIL_BYTES = 8 * 1024;
const MAX_TITLE = 80;
/** A transcript with no final `turn_ended` is "running" only while it is still being written. */
export const RUNNING_WINDOW_MS = 2 * 60 * 1000;
/** An unfinished run in the state database older than this is taken as a run that was killed. */
export const UNFINISHED_MAX_MS = 8 * 60 * 60 * 1000;

/** Collapse whitespace and cut to the title length. */
export function cleanTitle(text: string): string {
  const out = text.replace(/\s+/g, ' ').trim();
  return out.length > MAX_TITLE ? out.slice(0, MAX_TITLE - 1).trimEnd() + '\u2026' : out;
}

/** The first request of a chat out of the head of its transcript. */
export function titleFromHead(head: string): string {
  const firstLine = head.split('\n', 1)[0] ?? '';
  try {
    const parsed = JSON.parse(firstLine) as { message?: { content?: unknown } };
    const content = parsed.message?.content;
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? (content as { type?: string; text?: string }[]).filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text).join('\n')
        : '';
    return cleanTitle(requestFromUserText(text));
  } catch {
    // the first line was cut by the read limit: recover the request from the raw JSON text
    return cleanTitle(requestFromUserText(firstLine.replace(/\\n/g, '\n').replace(/\\"/g, '"')));
  }
}

/** Status from the last transcript line and how fresh the file is. */
export function statusFromTail(tail: string, updatedAt: number, now: number): AgentStatus {
  const lines = tail.split('\n').map((l) => l.trim()).filter(Boolean);
  const last = lines[lines.length - 1];
  if (last) {
    try {
      const parsed = JSON.parse(last) as { type?: string; status?: string };
      if (parsed.type === 'turn_ended') return parsed.status === 'success' ? 'success' : parsed.status === 'error' ? 'error' : 'stopped';
    } catch {
      // a partial or huge last line: the freshness check decides
    }
  }
  return now - updatedAt <= RUNNING_WINDOW_MS ? 'running' : 'stopped';
}

function readRange(file: string, start: number, length: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    return buf.toString('utf8', 0, fs.readSync(fd, buf, 0, length, start));
  } finally {
    fs.closeSync(fd);
  }
}

export interface AgentChat {
  id: string;
  title: string;
  status: AgentStatus;
  createdAt: number;
  updatedAt: number;
}

/** Every chat of a folder that could be read, newest added first. A transcript that cannot be read is skipped. */
export function readAgentChats(folder: string, opts: { home?: string; now?: number } = {}): AgentChat[] {
  const home = opts.home ?? os.homedir();
  const now = opts.now ?? Date.now();
  const found = new Map<string, { id: string; file: string; created: number; updated: number; size: number }>();
  for (const dir of transcriptDirs(folder, home)) {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const id = entry.isDirectory() ? entry.name : entry.name.replace(/\.jsonl$/, '');
      if (!CHAT_ID.test(id)) continue;
      const file = entry.isDirectory() ? path.join(dir, id, `${id}.jsonl`) : entry.name.endsWith('.jsonl') ? path.join(dir, entry.name) : '';
      if (!file) continue;
      try {
        const st = fs.statSync(file);
        if (!st.isFile() || st.size === 0) continue;
        found.set(id, { id, file, created: st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs, updated: st.mtimeMs, size: st.size });
      } catch {
        // not a transcript
      }
    }
  }
  const chats: AgentChat[] = [];
  for (const f of [...found.values()].sort((a, b) => b.created - a.created)) {
    try {
      const tailStart = Math.max(0, f.size - TAIL_BYTES);
      const status = statusFromTail(readRange(f.file, tailStart, f.size - tailStart), f.updated, now);
      chats.push({ id: f.id, title: '', status, createdAt: f.created, updatedAt: f.updated });
    } catch {
      // unreadable
    }
  }
  return chats;
}

/** The first request of one chat (read when it is the one shown, not for every chat). */
function firstRequest(folder: string, id: string, home: string): string {
  for (const dir of transcriptDirs(folder, home)) {
    for (const file of [path.join(dir, id, `${id}.jsonl`), path.join(dir, `${id}.jsonl`)]) {
      try {
        const size = fs.statSync(file).size;
        return titleFromHead(readRange(file, 0, Math.min(size, HEAD_BYTES)));
      } catch {
        // try the next spelling
      }
    }
  }
  return '';
}

/** Summary of a folder's agents from its chats (newest added first) and what the state database knows of them. */
export function agentsFromChats(
  folder: string,
  chats: AgentChat[],
  opts: { home?: string; now?: number; states?: ReadonlyMap<string, ChatState> } = {},
): AgentsInfo {
  const newest = chats[0];
  if (!newest) return NO_AGENTS;
  const now = opts.now ?? Date.now();
  const running = chats.filter((c) => isRunning(c, opts.states?.get(c.id), now));
  const title = opts.states?.get(newest.id)?.name || firstRequest(folder, newest.id, opts.home ?? os.homedir()) || 'Untitled chat';
  const status: AgentStatus = running.includes(newest) ? 'running' : newest.status;
  return { running: running.length, latest: { title, status, updatedAt: newest.updatedAt } };
}

export interface ChatState {
  /** The tab title Cursor shows. */
  name: string;
  /** Epoch ms when the current run began, null when no run is unfinished. */
  unfinishedRunAt: number | null;
}

/** `id<TAB>name<TAB>unfinishedRunAt` lines of the sqlite3 CLI -> map; a row without a usable id is skipped. */
export function parseStateRows(output: string): Map<string, ChatState> {
  const states = new Map<string, ChatState>();
  for (const line of output.split('\n')) {
    const [id, name = '', run = ''] = line.split('\t');
    if (!id || !CHAT_ID.test(id)) continue;
    const at = Number(run);
    states.set(id, { name: cleanTitle(name), unfinishedRunAt: run !== '' && Number.isFinite(at) && at > 0 ? at : null });
  }
  return states;
}

/**
 * The state of chats in Cursor's state database ("composerData:<id>": `name`, `unfinishedRunAt`), by exact key and
 * read only, through the system `sqlite3` CLI (the database is huge, so never a scan). An empty map when anything is missing.
 */
export function readChatStates(dbPath: string, ids: string[]): Map<string, ChatState> {
  const safe = [...new Set(ids.filter((id) => CHAT_ID.test(id)))];
  if (!safe.length || !fs.existsSync(dbPath)) return new Map();
  const keys = safe.map((id) => `'composerData:${id}'`).join(',');
  const sql =
    `select substr(key, 14), replace(replace(json_extract(value, '$.name'), char(10), ' '), char(9), ' '), ` +
    `coalesce(json_extract(value, '$.unfinishedRunAt'), '') from cursorDiskKV where key in (${keys});`;
  const bin = fs.existsSync('/usr/bin/sqlite3') ? '/usr/bin/sqlite3' : 'sqlite3';
  const r = capture([bin, '-readonly', '-separator', '\t', dbPath, sql], { timeout: 3000 });
  return r.ok ? parseStateRows(r.stdout) : new Map();
}

/** Which chats' state is worth asking for: the newest added (its title) and any touched recently enough to be running. */
export function chatsToLookUp(chats: AgentChat[], now: number = Date.now()): string[] {
  return chats.filter((c, i) => i === 0 || now - c.updatedAt <= UNFINISHED_MAX_MS).map((c) => c.id);
}

/** Is this chat running: a fresh unfinished transcript, or an unfinished run in the state database that nothing finished since. */
export function isRunning(chat: AgentChat, state: ChatState | undefined, now: number): boolean {
  if (chat.status === 'running') return true;
  const at = state?.unfinishedRunAt;
  if (!at || now - at > UNFINISHED_MAX_MS) return false;
  // the transcript was written after the run began and says the turn ended: it finished
  return !(chat.updatedAt > at && chat.status !== 'stopped');
}
