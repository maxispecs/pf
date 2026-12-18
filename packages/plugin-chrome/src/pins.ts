import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import type { ChromeError } from './chrome.js';

/**
 * Pinned Chrome tabs. A pin keeps the page's URL so it survives Chrome quitting (a tab id does not): it lives in
 * `~/.pf/chrome/pins.json` (folder 0700, file 0600) and is never printed, never put in `--json` and never sent to an
 * agent. What leaves this file is the pin id, the title and the site.
 */

export const PINS_SCHEMA = 1;
/** The most pins. */
export const MAX_PINS = 20;
/** Past this the pins file is refused (it is not ours). */
const MAX_PINS_BYTES = 256 * 1024;
const MAX_URL = 2048;
const MAX_TITLE = 200;

export interface ChromePin {
  /** Random hex: what `unpin` and `focus --pin` take. */
  id: string;
  url: string;
  title: string;
  /** The site (`github.com`), shown instead of the URL. */
  host: string;
  /** Epoch ms. */
  pinnedAt: number;
}

export const pinsFile = (): string => path.join(pfHome(), 'chrome', 'pins.json');

/** A pin id as pf prints it: lowercase hex, so it can never be read as an option. */
export const checkPinId = (value: string): boolean => /^[0-9a-f]{8,32}$/.test(value);

export const newPinId = (): string => crypto.randomBytes(8).toString('hex');

/** Only a web page can be pinned: `http` / `https`, a sane length. A pin is later opened with `open -a`, so nothing else is ever stored. */
export function pinnableUrl(url: string): boolean {
  if (!url || url.length > MAX_URL) return false;
  try {
    const u = new URL(url);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
  } catch {
    return false;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export type PinsResult = { pins: ChromePin[] } | { error: string };

/** The pins in a file text. A missing file is no pins; text that is not ours is an error (and is never replaced). */
export function parsePins(text: string | null): PinsResult {
  if (text === null || !text.trim()) return { pins: [] };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { error: 'is not valid JSON' };
  }
  if (!isObject(raw) || !Array.isArray(raw.pins)) return { error: 'has no "pins" list' };
  const pins: ChromePin[] = [];
  const seen = new Set<string>();
  for (const p of raw.pins) {
    if (!isObject(p)) return { error: 'has a pin that is not an object' };
    const at = typeof p.pinnedAt === 'string' ? Date.parse(p.pinnedAt) : typeof p.pinnedAt === 'number' ? p.pinnedAt : NaN;
    if (
      typeof p.id !== 'string' ||
      !checkPinId(p.id) ||
      seen.has(p.id) ||
      typeof p.url !== 'string' ||
      !pinnableUrl(p.url) ||
      typeof p.title !== 'string' ||
      typeof p.host !== 'string' ||
      !Number.isFinite(at)
    ) {
      return { error: 'has a pin with a bad id, url, title, host or pinnedAt' };
    }
    seen.add(p.id);
    pins.push({ id: p.id, url: p.url, title: p.title.slice(0, MAX_TITLE), host: p.host.slice(0, MAX_TITLE), pinnedAt: at });
  }
  if (pins.length > MAX_PINS) return { error: `has more than ${MAX_PINS} pins` };
  return { pins };
}

export function readPins(file: string = pinsFile()): PinsResult {
  let text: string;
  try {
    if (fs.statSync(file).size > MAX_PINS_BYTES) return { error: `${file} is too big to be a pins list` };
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return { pins: [] };
  }
  const got = parsePins(text);
  return 'error' in got ? { error: `${file} ${got.error}` } : got;
}

/** Write the pins (folder 0700, file 0600, atomic). Returns an error message, or null. */
export function writePins(pins: ChromePin[], file: string = pinsFile()): string | null {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const body = {
      schema: PINS_SCHEMA,
      pins: pins.map((p) => ({ id: p.id, url: p.url, title: p.title, host: p.host, pinnedAt: new Date(p.pinnedAt).toISOString() })),
    };
    fs.writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    return null;
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // nothing to clean
    }
    return `could not save ${file}: ${e instanceof Error ? e.message : String(e)}`;
  }
}

/** A tab as the matcher sees it. `key` is whatever the caller wants back (`<window>:<tab>`). */
export interface MatchTab {
  key: string;
  url: string;
  title: string;
  host: string;
}

const withoutHash = (url: string): string => {
  const at = url.indexOf('#');
  return at < 0 ? url : url.slice(0, at);
};

/**
 * Which open tab each pin stands for (pin id -> tab key). Three passes, each only for the pins still unmatched: the
 * same URL, the same URL without its `#fragment`, then the same site and title. A tab answers to one pin at most, and
 * tabs are taken in the order given (front window first). A tab with no URL (incognito) never matches. Pure.
 */
export function matchPins(pins: ChromePin[], tabs: MatchTab[]): Map<string, string> {
  const found = new Map<string, string>();
  const taken = new Set<string>();
  const passes: Array<(pin: ChromePin, tab: MatchTab) => boolean> = [
    (pin, tab) => tab.url === pin.url,
    (pin, tab) => withoutHash(tab.url) === withoutHash(pin.url),
    (pin, tab) => tab.host !== '' && tab.host === pin.host && tab.title !== '' && tab.title === pin.title,
  ];
  for (const same of passes) {
    for (const pin of pins) {
      if (found.has(pin.id)) continue;
      const tab = tabs.find((t) => t.url !== '' && !taken.has(t.key) && same(pin, t));
      if (!tab) continue;
      found.set(pin.id, tab.key);
      taken.add(tab.key);
    }
  }
  return found;
}

export interface NewPin {
  url: string;
  title: string;
  host: string;
}

/** Adds a pin (newest last). The same URL again is no change. Pure apart from the id and the clock. */
export function addPin(
  pins: ChromePin[],
  input: NewPin,
  now: number = Date.now(),
  id: string = newPinId(),
): { pins: ChromePin[]; pin: ChromePin; added: boolean } | ChromeError {
  const same = pins.find((p) => p.url === input.url);
  if (same) return { pins, pin: same, added: false };
  if (pins.length >= MAX_PINS) {
    return { error: `${MAX_PINS} pinned tabs is the most`, hint: 'unpin one first: pf chrome unpin <pin-id> (ids: pf chrome pins)', code: 1 };
  }
  const pin: ChromePin = { id, url: input.url, title: input.title.slice(0, MAX_TITLE), host: input.host.slice(0, MAX_TITLE), pinnedAt: now };
  return { pins: [...pins, pin], pin, added: true };
}
