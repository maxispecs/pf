import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from '@pulpfixer/kit/exec';
import { pfHome } from '@pulpfixer/kit/constants';
import type { ChromeList, ChromeTab } from './chrome.js';

/**
 * Site icons for the switcher's Chrome rows. Chrome keeps the favicon of every page it showed in the `Favicons`
 * database of each profile; pf reads a *copy* of that file (Chrome has it open) with the system `sqlite3`, read only,
 * and keeps the one small PNG per site in `~/.pf/chrome/icons/` (folder 0700, files 0600, named by a hash of the
 * site). Nothing is fetched from the network. The panel is handed the PNG's path in `icon`, never a URL: the lookup
 * works from the site (`github.com`) and Chrome's own page URLs stay inside Chrome's database. An incognito tab has
 * no site, so it has no icon.
 */

/** A kept icon is looked up again after this long. */
export const ICON_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** A site Chrome has no icon for is not asked again for this long. */
export const MISS_TTL_MS = 24 * 60 * 60 * 1000;
/** Files nobody asked for in this long are removed. */
const PRUNE_MS = 30 * 24 * 60 * 60 * 1000;
/** At most this many sites get an icon per list. */
export const MAX_ICON_HOSTS = 150;
/** Sites per sqlite3 call, so the hex output stays below the capture buffer. */
const CHUNK = 15;
/** A bitmap bigger than this is skipped (the output of one call is about 2 x this x CHUNK). */
const MAX_BITMAP = 16000;
const MIN_BITMAP = 60;
/** Chrome stores several sizes; the panel draws about 20 points, so 64 px is the sharp one on a retina screen. */
const WANT_WIDTH = 64;
const MAX_SIDE = 512;

export const iconsDir = (): string => path.join(pfHome(), 'chrome', 'icons');

/** `PF_CHROME_ICONS=0` turns the icons off (the panel then keeps the Chrome icon). */
export const iconsEnabled = (): boolean => process.env.PF_CHROME_ICONS !== '0';

/** Chrome's own data folder; `PF_CHROME_DIR` replaces it (tests). */
export const chromeDataDir = (): string =>
  process.env.PF_CHROME_DIR ?? path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');

/** A web site name that can safely go into a query and a file name hash: letters, digits, dots and dashes only. */
export const iconHost = (host: string): boolean =>
  host !== 'file' && host.length <= 253 && /^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/i.test(host);

export const iconFileName = (host: string): string => crypto.createHash('sha256').update(host.toLowerCase()).digest('hex').slice(0, 24) + '.png';

/** A PNG of a sane size: the signature, then an IHDR no wider or taller than `MAX_SIDE`. */
export function isPng(buf: Buffer): boolean {
  if (buf.length < 33 || buf.length > MAX_BITMAP * 4) return false;
  if (buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) return false;
  if (buf.toString('latin1', 12, 16) !== 'IHDR') return false;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  return w >= 1 && h >= 1 && w <= MAX_SIDE && h <= MAX_SIDE;
}

/** The `Favicons` files of Chrome's profiles, `Default` first. A missing folder is none. */
export function faviconFiles(dir: string = chromeDataDir()): string[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const profiles = names
    .filter((n) => n === 'Default' || /^Profile \d{1,3}$/.test(n))
    .sort((a, b) => (a === 'Default' ? -1 : b === 'Default' ? 1 : a.localeCompare(b, 'en', { numeric: true })));
  const found: string[] = [];
  for (const p of profiles) {
    const file = path.join(dir, p, 'Favicons');
    try {
      if (fs.statSync(file).isFile()) found.push(file);
    } catch {
      // no favicon file in that profile
    }
  }
  return found;
}

const quote = (s: string): string => `'${s.replace(/'/g, "''")}'`;

/**
 * One statement per site: the best-sized bitmap of any page of that site (http or https, with or without `www.`, with
 * or without a port). The page URLs are matched as a range on the index (`https://h/` up to `https://h0`), so no
 * wildcard is involved. Every host passed `iconHost`, and is quoted anyway.
 */
export function iconQuery(hosts: string[]): string {
  const stmts: string[] = [];
  for (const host of hosts) {
    if (!iconHost(host)) continue;
    const ranges: string[] = [];
    for (const scheme of ['https', 'http']) {
      for (const h of [host, `www.${host}`]) {
        for (const term of ['/', ':']) {
          const lo = `${scheme}://${h}${term}`;
          const hi = `${scheme}://${h}${String.fromCharCode(term.charCodeAt(0) + 1)}`;
          ranges.push(`(m.page_url >= ${quote(lo)} and m.page_url < ${quote(hi)})`);
        }
      }
    }
    stmts.push(
      `select ${quote(host)}, hex(b.image_data) from icon_mapping m join favicon_bitmaps b on b.icon_id = m.icon_id ` +
        `where (${ranges.join(' or ')}) and b.image_data is not null and length(b.image_data) between ${MIN_BITMAP} and ${MAX_BITMAP} ` +
        `order by abs(coalesce(b.width, 0) - ${WANT_WIDTH}), b.width limit 1;`,
    );
  }
  return stmts.join('\n');
}

/** `host|HEX` lines of the sqlite3 CLI -> the PNG of each host. A line that is not a PNG is skipped. Pure. */
export function parseIconRows(stdout: string): Map<string, Buffer> {
  const out = new Map<string, Buffer>();
  for (const line of stdout.split('\n')) {
    const at = line.indexOf('|');
    if (at < 1) continue;
    const host = line.slice(0, at);
    const hex = line.slice(at + 1).trim();
    if (!iconHost(host) || hex.length < MIN_BITMAP * 2 || hex.length % 2 || !/^[0-9a-f]+$/i.test(hex)) continue;
    const png = Buffer.from(hex, 'hex');
    if (isPng(png)) out.set(host, png);
  }
  return out;
}

export interface IconOptions {
  /** Where the PNGs are kept (default `~/.pf/chrome/icons`). */
  dir?: string;
  /** Chrome's data folder (default `PF_CHROME_DIR` or the macOS one). */
  chromeDir?: string;
  /** Epoch ms. */
  now?: number;
  /** Runs `sqlite3`; tests inject one. */
  run?: (argv: string[]) => { ok: boolean; stdout: string };
}

const ageOf = (file: string, now: number): number | null => {
  try {
    return now - fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
};

const touch = (file: string, now: number): void => {
  try {
    fs.utimesSync(file, new Date(now), new Date(now));
  } catch {
    // best effort
  }
};

function writeFileAtomic(file: string, data: Buffer): void {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function prune(dir: string, now: number): void {
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!/^[0-9a-f]{24}\.(png|none)$/.test(name)) continue;
      const age = ageOf(path.join(dir, name), now);
      if (age !== null && age > PRUNE_MS) fs.rmSync(path.join(dir, name), { force: true });
    }
  } catch {
    // best effort
  }
}

/**
 * The icon file of each site, kept up to date from Chrome's favicon database. Sites with a fresh icon (or a fresh
 * "no icon") cost nothing; the database is copied and read only for the rest. Never throws: a missing Chrome folder,
 * a database that is not what is expected or a missing `sqlite3` just means fewer icons.
 */
export function loadIcons(hosts: Iterable<string>, opts: IconOptions = {}): Map<string, string> {
  const dir = opts.dir ?? iconsDir();
  const now = opts.now ?? Date.now();
  const have = new Map<string, string>();
  const want: string[] = [];
  const seen = new Set<string>();
  for (const host of hosts) {
    if (seen.has(host) || !iconHost(host)) continue;
    seen.add(host);
    if (seen.size > MAX_ICON_HOSTS) break;
    const file = path.join(dir, iconFileName(host));
    const age = ageOf(file, now);
    if (age !== null) have.set(host, file);
    if (age !== null && age < ICON_TTL_MS) continue;
    const miss = ageOf(file.replace(/\.png$/, '.none'), now);
    if (age === null && miss !== null && miss < MISS_TTL_MS) continue;
    want.push(host);
  }
  if (!want.length) return have;

  const sources = faviconFiles(opts.chromeDir);
  if (!sources.length) return have;
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
  } catch {
    return have;
  }

  const bin = fs.existsSync('/usr/bin/sqlite3') ? '/usr/bin/sqlite3' : 'sqlite3';
  const run = opts.run ?? ((argv: string[]) => capture(argv, { timeout: 8000 }));
  let pending = [...want];
  let tmpDir: string | null = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pf-chrome-icons-'));
    for (const source of sources) {
      if (!pending.length) break;
      // Chrome has the file open: read a copy, never the live file
      const copy = path.join(tmpDir, 'Favicons');
      try {
        fs.copyFileSync(source, copy);
        fs.chmodSync(copy, 0o600);
      } catch {
        continue;
      }
      const left = new Set(pending);
      for (let i = 0; i < pending.length; i += CHUNK) {
        const chunk = pending.slice(i, i + CHUNK);
        const sql = iconQuery(chunk);
        if (!sql) continue;
        const r = run([bin, '-readonly', copy, sql]);
        if (!r.ok) continue;
        for (const [host, png] of parseIconRows(r.stdout)) {
          if (!left.has(host)) continue;
          const file = path.join(dir, iconFileName(host));
          try {
            writeFileAtomic(file, png);
            have.set(host, file);
            left.delete(host);
            fs.rmSync(file.replace(/\.png$/, '.none'), { force: true });
          } catch {
            // an icon that cannot be kept is no icon
          }
        }
      }
      pending = pending.filter((h) => left.has(h));
    }
  } catch {
    // no temp folder: no icons this time
    pending = [];
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
  // asked and Chrome has none: remember that for a day (a stale icon is kept and its age restarts)
  for (const host of pending) {
    const file = path.join(dir, iconFileName(host));
    if (have.has(host)) touch(file, now);
    else {
      try {
        fs.writeFileSync(file.replace(/\.png$/, '.none'), '', { mode: 0o600 });
      } catch {
        // best effort
      }
    }
  }
  prune(dir, now);
  return have;
}

/**
 * The list with `icon` (the PNG's path) on every tab and pin that has a site Chrome has an icon for. Off with
 * `PF_CHROME_ICONS=0`. Pure data plus the cache above; the full URL is never involved.
 */
export function withIcons(list: ChromeList, opts: IconOptions = {}): ChromeList {
  if (!iconsEnabled()) return list;
  const hosts = new Set<string>();
  for (const w of list.windows) if (!w.incognito) for (const t of w.tabs) if (t.host) hosts.add(t.host);
  for (const p of list.pins ?? []) if (p.host) hosts.add(p.host);
  const icons = loadIcons(hosts, opts);
  if (!icons.size) return list;
  const tab = (t: ChromeTab): ChromeTab => (icons.has(t.host) ? { ...t, icon: icons.get(t.host)! } : t);
  return {
    ...list,
    windows: list.windows.map((w) => (w.incognito ? w : { ...w, tabs: w.tabs.map(tab), activeTab: w.activeTab ? tab(w.activeTab) : null })),
    ...(list.pins ? { pins: list.pins.map((p) => (icons.has(p.host) ? { ...p, icon: icons.get(p.host)! } : p)) } : {}),
  };
}
