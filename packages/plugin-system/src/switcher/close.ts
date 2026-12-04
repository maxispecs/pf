import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';

/**
 * Close requests: how the switcher closes a Cursor window (the Delete key in Active) without the Accessibility permission.
 * Cursor has no command line or script for closing a window, so pf leaves a note and the pulpfixer extension, which runs
 * in every window, closes its own: `~/.pf/switcher/close/<sha256 of the folder>.json` holds `{ "at": ISO time, "path":
 * absolute folder or `.code-workspace` file }`. The extension in the window whose folder it is takes the file (deletes
 * it) and runs `workbench.action.closeWindow`; a request older than `CLOSE_MAX_AGE_MS` is stale and ignored. The format
 * is written by the extension too (`ext-pulpfixer-vscode/src/closeRequests.ts`, which cannot import this package).
 * Only a folder path, never content. Cursor still asks about unsaved files before it closes.
 */

/** A request nobody took after this long is dropped (a window that was not running the extension). */
export const CLOSE_MAX_AGE_MS = 30_000;

export function closeDir(): string {
  return path.join(pfHome(), 'switcher', 'close');
}

/** The file name of a folder's request (the folder is hashed, so it is never a path component). */
export function closeFileName(folder: string): string {
  return crypto.createHash('sha256').update(folder).digest('hex').slice(0, 32) + '.json';
}

export function closeRequestText(folder: string, at: number = Date.now()): string {
  return JSON.stringify({ at: new Date(at).toISOString(), path: folder }) + '\n';
}

export interface CloseResult {
  file: string;
  /** requests nobody took that were removed on the way */
  swept: number;
}

/** Drops the requests older than `CLOSE_MAX_AGE_MS`; never throws. */
export function sweepCloseRequests(dir: string = closeDir(), now: number = Date.now()): number {
  let swept = 0;
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return 0;
  }
  for (const name of names) {
    if (!/^[0-9a-f]{32}\.json$/.test(name)) continue;
    const file = path.join(dir, name);
    try {
      if (now - fs.statSync(file).mtimeMs > CLOSE_MAX_AGE_MS) {
        fs.rmSync(file, { force: true });
        swept++;
      }
    } catch {
      // gone already
    }
  }
  return swept;
}

/** Leaves the request for `folder` (folder 0700, file 0600, atomic: the extension never reads half of it). */
export function requestClose(folder: string, dir: string = closeDir(), at: number = Date.now()): CloseResult {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const swept = sweepCloseRequests(dir, at);
  const file = path.join(dir, closeFileName(folder));
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, closeRequestText(folder, at), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  return { file, swept };
}
