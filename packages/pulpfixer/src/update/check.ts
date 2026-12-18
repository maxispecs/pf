import { spawn } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { PACKAGE_NAME, REGISTRY_URL, pfHome } from '@pulpfixer/kit/constants';
import { capture } from '@pulpfixer/kit/exec';
import { compareVersions, readJson } from '@pulpfixer/kit/util';
import { displayVersion } from '@pulpfixer/kit/version';

const DAY = 24 * 60 * 60 * 1000;

interface State {
  checkedAt?: number;
  latest?: string;
}

function statePath(): string {
  return path.join(pfHome(), 'state.json');
}

/** Latest version seen by the last background check, if any. Never touches the network. */
export function cachedLatest(): string | undefined {
  return readJson<State>(statePath())?.latest;
}

/** When the last check ran (epoch ms), if any. Never touches the network. */
export function cachedCheckedAt(): number | undefined {
  return readJson<State>(statePath())?.checkedAt;
}

/** What `pf update --status --json` prints (schema 1); the pulpfixer service reads it for its menu bar icon. */
export interface UpdateStatus {
  schema: 1;
  /** The pf that answered, as shown (`2.15`). */
  current: string;
  /** The latest published version, as shown; absent when unknown. */
  latest?: string;
  /** The registry has a newer pf than `current`. */
  available: boolean;
  /** When the registry was asked (epoch ms); absent when it never was. */
  checkedAt?: number;
  /** Why the registry could not be asked. */
  error?: string;
}

/** Pure: compare the running version with the latest one that is known. */
export function updateStatus(current: string, latest: string | undefined, checkedAt?: number, error?: string): UpdateStatus {
  return {
    schema: 1,
    current: displayVersion(current),
    ...(latest ? { latest: displayVersion(latest) } : {}),
    available: !!latest && compareVersions(latest, current) > 0,
    ...(checkedAt ? { checkedAt } : {}),
    ...(error ? { error } : {}),
  };
}

/** Ask the registry for the latest published version. Slow: only for `pf update` and `pf doctor`. */
export function fetchLatest(timeoutMs = 20_000): { version?: string; error?: string } {
  const r = capture(['npm', 'view', PACKAGE_NAME, 'version', '--registry', REGISTRY_URL], {
    timeout: timeoutMs,
    cwd: os.tmpdir(),
  });
  const v = r.stdout.trim().split('\n').pop()?.trim() ?? '';
  if (r.ok && /^\d+\.\d+/.test(v)) return { version: v };
  const msg = (r.stderr.match(/npm (?:error|ERR!) (?:code )?(E\w+|\d{3}[^\n]*)/)?.[1] ?? r.stderr.trim().split('\n')[0] ?? '').trim();
  return { error: msg || 'registry unreachable' };
}

const BACKGROUND_SCRIPT = `
const [file, registry, pkg] = process.argv.slice(1);
const fs = require('fs'), path = require('path');
require('child_process').execFile('npm', ['view', pkg, 'version', '--registry', registry], { timeout: 20000, cwd: require('os').tmpdir() }, (e, o) => {
  const v = String(o || '').trim().split('\\n').pop().trim();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ checkedAt: Date.now(), latest: !e && /^\\d/.test(v) ? v : undefined }));
  } catch {}
});
`;

/**
 * Refresh the cached latest version in a detached process when it is older than a day.
 * Never blocks and never throws. Skipped in CI, without a terminal, or with PF_NO_UPDATE_CHECK.
 */
export function refreshInBackground(): void {
  try {
    if (process.env.PF_NO_UPDATE_CHECK || process.env.CI || !process.stderr.isTTY) return;
    const state = readJson<State>(statePath());
    if (state?.checkedAt && Date.now() - state.checkedAt < DAY) return;
    const child = spawn(process.execPath, ['-e', BACKGROUND_SCRIPT, statePath(), REGISTRY_URL, PACKAGE_NAME], {
      detached: true,
      stdio: 'ignore',
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // an update check must never break a command
  }
}
