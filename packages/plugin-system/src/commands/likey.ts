import fs from 'node:fs';
import path from 'node:path';
import type { Command } from '@pulpfixer/kit/types';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { likeyStateDir } from '../likeyfeature.js';

const USAGE = `Usage:
  pf likey [list] [--json] [--limit <n>] [--kind page|selection]
                                   what Likey saved, newest first (needs "Also save to pf" in Likey's settings)
  pf likey path                    the folder the saves land in`;

/** What `pf likey` shows of a saved thing: the fields of the extension's item that matter outside the browser. */
export interface SavedItem {
  id: string;
  kind: 'page' | 'selection';
  savedAt: number;
  url: string;
  sourceUrl: string;
  title: string;
  site: string;
  note?: string;
  selection?: { text: string; heading?: string; fragmentUrl?: string };
  description?: string;
  extra?: Record<string, string | number | boolean>;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

/** Read one file's JSON into a `SavedItem`, or null when it is not a usable item (never trusted beyond these checks). */
export function parseSaved(raw: unknown): SavedItem | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  if (r.schema !== 1 || (r.kind !== 'page' && r.kind !== 'selection')) return null;
  const id = str(r.id);
  const url = str(r.url);
  if (!id || !url || typeof r.savedAt !== 'number' || !Number.isFinite(r.savedAt)) return null;
  if (!/^https?:\/\//.test(url)) return null;
  const item: SavedItem = { id, kind: r.kind, savedAt: r.savedAt, url, sourceUrl: str(r.sourceUrl) ?? url, title: str(r.title) ?? url, site: str(r.site) ?? '' };
  const note = str(r.note);
  if (note) item.note = note;
  const sel = r.selection as { text?: unknown; heading?: unknown; fragmentUrl?: unknown } | undefined;
  if (sel && str(sel.text)) {
    item.selection = { text: str(sel.text)! };
    if (str(sel.heading)) item.selection.heading = str(sel.heading)!;
    if (str(sel.fragmentUrl)) item.selection.fragmentUrl = str(sel.fragmentUrl)!;
  }
  const description = str((r.page as { description?: unknown } | undefined)?.description);
  if (description) item.description = description;
  if (typeof r.extra === 'object' && r.extra !== null && !Array.isArray(r.extra)) {
    const extra: Record<string, string | number | boolean> = {};
    for (const [k, v] of Object.entries(r.extra)) if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') extra[k] = v;
    if (Object.keys(extra).length) item.extra = extra;
  }
  return item;
}

/** Every saved thing in the state folder, newest first. A damaged or foreign file is skipped. */
export function readSaved(dir: string = likeyStateDir()): SavedItem[] {
  const folder = path.join(dir, 'items');
  let names: string[];
  try {
    names = fs.readdirSync(folder);
  } catch {
    return [];
  }
  const items: SavedItem[] = [];
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    try {
      const item = parseSaved(JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8')));
      if (item) items.push(item);
    } catch {
      // damaged: Likey replaces it on the next save
    }
  }
  return items.sort((a, b) => b.savedAt - a.savedAt || (a.id < b.id ? 1 : -1));
}

const when = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').slice(0, 16);
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export const likeyCommand: Command = {
  name: 'likey',
  summary: 'What the Likey Chrome extension saved (pf suite enable likey)',
  group: 'Tools',
  usage: 'pf likey [list [--json] [--limit <n>] [--kind page|selection] | path]',
  async run(_ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const limitText = takeOption(rest, '--limit');
    const kind = takeOption(rest, '--kind');
    const sub = rest.shift() ?? 'list';
    const fail = (message: string, code = 2): number => {
      process.stderr.write(`${badgeLabel('error', err())} ${message}\n${code === 2 ? USAGE + '\n' : ''}`);
      return code;
    };
    if (sub !== 'list' && sub !== 'path') return fail(`unknown subcommand "${sub}"`);
    if (rest.length) return fail(`unexpected "${rest[0]}"`);
    if (sub === 'path') {
      process.stdout.write(likeyStateDir() + '\n');
      return 0;
    }
    if (kind !== undefined && kind !== 'page' && kind !== 'selection') return fail('--kind is page or selection');
    let limit = Infinity;
    if (limitText !== undefined) {
      limit = Number(limitText);
      if (!Number.isInteger(limit) || limit < 1) return fail('--limit needs a positive whole number');
    }
    const items = readSaved().filter((i) => !kind || i.kind === kind).slice(0, limit);
    if (json) {
      process.stdout.write(JSON.stringify({ schema: 1, dir: likeyStateDir(), items }, null, 2) + '\n');
      return 0;
    }
    const c = out();
    if (!items.length) {
      process.stdout.write(`nothing saved yet ${c.dim(`(${shortHome(likeyStateDir())}): turn on "Also save to pf" in Likey's settings, after pf suite enable likey`)}\n`);
      return 0;
    }
    process.stdout.write(
      table(
        ['saved', 'kind', 'site', 'title'],
        items.map((i) => [when(i.savedAt), i.kind, i.site, cut(i.selection ? `“${i.selection.text.replace(/\s+/g, ' ')}”` : i.title, 70)]),
        c,
      ) + '\n',
    );
    return 0;
  },
};
