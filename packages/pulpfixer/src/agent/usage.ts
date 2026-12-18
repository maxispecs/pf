import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';

/**
 * Tokens the agent CLIs report for a run. Only a run whose CLI prints a result event can be counted
 * (`pf agent` tasks that exit on their own: `pf rp --deploy`, a skill task); an interactive session
 * owns the terminal and reports nothing to pf. Each counted run is one line in `~/.pf/agent/usage.jsonl`
 * (counts, model, repo folder and time; never a prompt or an answer).
 */

export interface TokenUsage {
  /** Prompt tokens that were not served from the cache. */
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface UsageRecord extends TokenUsage {
  /** ISO time the run ended. */
  at: string;
  agent: string;
  model?: string;
  /** The folder the agent ran in. */
  cwd: string;
  turns?: number;
  costUsd?: number;
  durationMs?: number;
  /** False when the agent stopped with an error (the tokens were still spent). */
  ok: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const count = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined);
const first = (o: Obj, ...keys: string[]): number | undefined => {
  for (const k of keys) {
    const n = count(o[k]);
    if (n !== undefined) return n;
  }
  return undefined;
};

export const NO_USAGE: TokenUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

/**
 * The counts in a result event's `usage`: Claude writes `input_tokens`, `output_tokens`,
 * `cache_read_input_tokens`, `cache_creation_input_tokens`; Cursor writes `inputTokens`, `outputTokens`,
 * `cacheReadTokens`, `cacheWriteTokens`. Null when none of them is there.
 */
export function parseUsage(v: unknown): TokenUsage | null {
  if (!isObj(v)) return null;
  const input = first(v, 'input_tokens', 'inputTokens');
  const output = first(v, 'output_tokens', 'outputTokens');
  const cacheRead = first(v, 'cache_read_input_tokens', 'cacheReadTokens', 'cache_read_tokens');
  const cacheWrite = first(v, 'cache_creation_input_tokens', 'cacheWriteTokens', 'cache_write_tokens');
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return null;
  return { input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 };
}

export const totalTokens = (u: TokenUsage): number => u.input + u.output + u.cacheRead + u.cacheWrite;

export function addUsage(a: TokenUsage, b: TokenUsage): TokenUsage {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite };
}

/** `950`, `8.2k`, `12k`, `1.3M`. */
export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  const unit = n < 1_000_000 ? { div: 1000, s: 'k' } : { div: 1_000_000, s: 'M' };
  const v = n / unit.div;
  return `${v >= 10 ? Math.round(v) : Math.round(v * 10) / 10}${unit.s}`;
}

/** `8.2k tokens` for a run's closing line; the cache share is shown only when there is one. */
export function describeUsage(u: TokenUsage): string {
  const cached = u.cacheRead + u.cacheWrite;
  return `${formatTokens(totalTokens(u))} tokens${cached > 0 ? ` (${formatTokens(cached)} cached)` : ''}`;
}

export function usageFile(): string {
  return path.join(pfHome(), 'agent', 'usage.jsonl');
}

/** Append one run to the log (owner-only). Never throws: a log that cannot be written must not fail the task. */
export function appendUsage(record: UsageRecord, file = usageFile()): boolean {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.appendFileSync(file, JSON.stringify(record) + '\n', { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Valid records from the log text; a damaged or foreign line is skipped. */
export function parseUsageLog(text: string): UsageRecord[] {
  const out: UsageRecord[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o: unknown;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isObj(o) || typeof o.at !== 'string' || !Number.isFinite(Date.parse(o.at)) || typeof o.agent !== 'string' || typeof o.cwd !== 'string') continue;
    const [input, output, cacheRead, cacheWrite] = [o.input, o.output, o.cacheRead, o.cacheWrite].map(count);
    if (input === undefined && output === undefined) continue;
    const u: TokenUsage = { input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 };
    const turns = count(o.turns);
    const duration = count(o.durationMs);
    out.push({
      ...u,
      at: o.at,
      agent: o.agent,
      cwd: o.cwd,
      ok: o.ok !== false,
      ...(typeof o.model === 'string' && o.model ? { model: o.model } : {}),
      ...(turns !== undefined ? { turns } : {}),
      ...(typeof o.costUsd === 'number' && Number.isFinite(o.costUsd) && o.costUsd >= 0 ? { costUsd: o.costUsd } : {}),
      ...(duration !== undefined ? { durationMs: duration } : {}),
    });
  }
  return out;
}

export function readUsage(file = usageFile()): UsageRecord[] {
  try {
    return parseUsageLog(fs.readFileSync(file, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * `--since` value -> the start time: `24h`, `7d`, `2w`, `3m` (months of 30 days), or a date (`2026-12-01`).
 * Null when it is none of those.
 */
export function parseSince(text: string, now = Date.now()): number | null {
  const m = /^(\d{1,4})([hdwm])$/i.exec(text.trim());
  if (m) {
    const unit = { h: 3_600_000, d: 86_400_000, w: 7 * 86_400_000, m: 30 * 86_400_000 }[m[2]!.toLowerCase() as 'h' | 'd' | 'w' | 'm'];
    return now - Number(m[1]) * unit;
  }
  if (/^\d{4}-\d{2}-\d{2}([T ].*)?$/.test(text.trim())) {
    const t = Date.parse(text.trim());
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export interface UsageGroup extends TokenUsage {
  key: string;
  runs: number;
  costUsd: number;
}

export type UsageBy = 'agent' | 'model' | 'repo' | 'day';

function keyOf(r: UsageRecord, by: UsageBy): string {
  if (by === 'agent') return r.agent;
  if (by === 'model') return r.model ?? '(unknown)';
  if (by === 'day') return r.at.slice(0, 10);
  return r.cwd;
}

/** Totals per agent, model, repo folder or day, the biggest first (days: newest first). */
export function groupUsage(records: UsageRecord[], by: UsageBy): UsageGroup[] {
  const groups = new Map<string, UsageGroup>();
  for (const r of records) {
    const key = keyOf(r, by);
    const g = groups.get(key) ?? { key, runs: 0, costUsd: 0, ...NO_USAGE };
    Object.assign(g, addUsage(g, r), { runs: g.runs + 1, costUsd: g.costUsd + (r.costUsd ?? 0) });
    groups.set(key, g);
  }
  const list = [...groups.values()];
  return by === 'day' ? list.sort((a, b) => b.key.localeCompare(a.key)) : list.sort((a, b) => totalTokens(b) - totalTokens(a) || a.key.localeCompare(b.key));
}

export function sumUsage(records: UsageRecord[]): UsageGroup {
  return groupUsage(records.map((r) => ({ ...r, cwd: 'all' })), 'repo')[0] ?? { key: 'all', runs: 0, costUsd: 0, ...NO_USAGE };
}
