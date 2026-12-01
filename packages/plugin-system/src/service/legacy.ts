import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from '@pulpfixer/kit/exec';
import { pfHome } from '@pulpfixer/kit/constants';

/**
 * The window switcher used to be its own helper (`~/.pf/switcher/PfSwitcher.app`, LaunchAgent
 * `com.pulpfixer.switcher`). It is a module of the pulpfixer service now. These helpers find that old install so
 * `pf service install` and `pf update` can replace it: both register the same hotkey, so the old one is stopped
 * first, and its files are removed once the service runs.
 */
export const LEGACY_LABEL = 'com.pulpfixer.switcher';

export interface LegacyPaths {
  dir: string;
  launchAgent: string;
}

export function legacyPaths(): LegacyPaths {
  const agents = process.env.PF_LAUNCH_AGENTS_DIR ?? path.join(os.homedir(), 'Library', 'LaunchAgents');
  return { dir: path.join(pfHome(), 'switcher'), launchAgent: path.join(agents, `${LEGACY_LABEL}.plist`) };
}

/** What an old install left on disk (empty: nothing to migrate). The folder only counts when it holds the old app or config. */
export function legacyLeftovers(): string[] {
  const p = legacyPaths();
  const found: string[] = [];
  if (fs.existsSync(p.launchAgent)) found.push(p.launchAgent);
  const holdsOld = ['PfSwitcher.app', 'helper.json', 'helper.log'].some((n) => fs.existsSync(path.join(p.dir, n)));
  if (holdsOld) found.push(p.dir);
  return found;
}

const uid = (): number => (typeof process.getuid === 'function' ? process.getuid() : 0);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

function legacyLoaded(): boolean {
  return capture(['launchctl', 'print', `gui/${uid()}/${LEGACY_LABEL}`], { timeout: 10_000 }).ok;
}

/** Stop the old helper (no error when it was not loaded) and wait until launchd has let go of it. */
export async function stopLegacy(): Promise<void> {
  if (process.platform !== 'darwin') return;
  capture(['launchctl', 'bootout', `gui/${uid()}/${LEGACY_LABEL}`], { timeout: 10_000 });
  for (let i = 0; i < 25 && legacyLoaded(); i++) await sleep(200);
}

/** Remove the old app, config, log and LaunchAgent. Call it once the service runs. */
export function removeLegacy(): string[] {
  const left = legacyLeftovers();
  const p = legacyPaths();
  fs.rmSync(p.launchAgent, { force: true });
  for (const n of ['PfSwitcher.app', 'helper.json', 'helper.log']) fs.rmSync(path.join(p.dir, n), { recursive: true, force: true });
  // the folder goes only when nothing else is in it
  try {
    fs.rmdirSync(p.dir);
  } catch {
    // not empty or already gone
  }
  return left;
}
