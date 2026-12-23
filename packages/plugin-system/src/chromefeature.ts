import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { capture } from '@pulpfixer/kit/exec';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { interactive } from '@pulpfixer/kit/util';
import { bridgePlanLines, chromeDriverInfo, driverDetail, enableBridge } from './chromebridge.js';
import { refreshService, servicePaths } from './service/install.js';
import { featureRecorded, recordEnabled, suiteStatePath } from './suitestate.js';
import type { SuiteFeature } from './suitefile.js';

/**
 * The `chrome` suite feature: the Chrome category of the window switcher. There is nothing to install: it records
 * that the user wants it (`suite-state.json`), and the switcher module's options in `service.json` say so
 * (`modules.ts`), so the panel runs `pf chrome windows --json` only for someone who turned this on. The command
 * itself is the built-in `chrome` plugin (`@pulpfixer/plugin-chrome`); plugin-system never imports it.
 *
 * It also sets up the Chrome bridge extension (`chromebridge.ts`), so that Chrome is read without macOS Automation
 * once the extension is loaded; a failure to fetch it is a warning and the category falls back to AppleScript.
 */
export const CHROME_FEATURE = 'chrome';
export const CHROME_BUNDLE_ID = 'com.google.Chrome';

/** Where Google Chrome lives. `PF_CHROME_APP` (tests) replaces the search with that one path. */
export function chromeAppPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.PF_CHROME_APP !== undefined) return env.PF_CHROME_APP ? [env.PF_CHROME_APP] : [];
  return ['/Applications/Google Chrome.app', path.join(os.homedir(), 'Applications', 'Google Chrome.app')];
}

/** Is Google Chrome on this Mac? The usual folders, then Spotlight's index by bundle id (an app kept somewhere else). */
export function chromeInstalled(env: NodeJS.ProcessEnv = process.env): boolean {
  if (process.platform !== 'darwin') return false;
  if (chromeAppPaths(env).some((p) => fs.existsSync(p))) return true;
  if (env.PF_CHROME_APP !== undefined) return false;
  const r = capture(['mdfind', `kMDItemCFBundleIdentifier == "${CHROME_BUNDLE_ID}"`], { timeout: 10_000 });
  return r.ok && r.stdout.trim().length > 0;
}

/** Was the feature turned on here (`pf suite enable chrome`)? */
export const chromeEnabled = (): boolean => featureRecorded(CHROME_FEATURE);

export function chromeFeatureStatus(feature: SuiteFeature): { feature: SuiteFeature; state: 'on' | 'partial' | 'off' | 'unavailable'; detail: string } {
  if (process.platform !== 'darwin') return { feature, state: 'unavailable', detail: 'macOS only' };
  if (!chromeInstalled()) return { feature, state: 'unavailable', detail: 'Google Chrome not found here' };
  if (!chromeEnabled()) return { feature, state: 'off', detail: 'the switcher has no Chrome category' };
  const installed = fs.existsSync(servicePaths().binary);
  return installed
    ? { feature, state: 'on', detail: `the switcher shows a Chrome category; ${driverDetail(chromeDriverInfo())}` }
    : { feature, state: 'partial', detail: 'turned on, but the pulpfixer service is not installed: pf suite enable pulpfixer' };
}

/**
 * `pf suite enable chrome`: show what it does, confirm, record it, set up the Chrome bridge extension and refresh the
 * service. `bridge: false` (`--no-bridge`) leaves the extension out; without a choice a terminal is asked. Returns the exit code.
 */
export async function enableChrome(feature: SuiteFeature, opts: { yes?: boolean; dryRun?: boolean; offline?: boolean; bridge?: boolean } = {}): Promise<number> {
  const c = out();
  const say = (text: string): void => {
    process.stdout.write(text + '\n');
  };
  const fail = (message: string, hint?: string): number => {
    process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
    if (hint) process.stderr.write(`  ${c.dim(hint)}\n`);
    return 1;
  };
  if (process.platform !== 'darwin') return fail('the Chrome category is for macOS only (the switcher is a macOS app)');
  if (!chromeInstalled()) return fail('Google Chrome was not found on this Mac', 'install it first (https://www.google.com/chrome/)');

  say(c.bold('Chrome category'));
  say(`  switcher    adds a ${c.bold('Chrome')} category: your Chrome windows, one row each; typing also finds tabs`);
  say(`  reads       window and tab titles and sites (never full URLs), through ${c.dim('pf chrome windows --json')}`);
  say(`  records     ${c.dim('that it is on, in ' + shortHome(suiteStatePath()))}`);
  if (opts.bridge !== false) for (const line of bridgePlanLines(c)) say(line);
  else say(`  permission  macOS asks once whether the pulpfixer app may control Google Chrome (Automation); say yes`);
  if (opts.dryRun) {
    say(`\n${c.dim('dry run: nothing was changed')}`);
    return 0;
  }
  if (!opts.yes) {
    if (!interactive()) return fail('no terminal to confirm in', 'pass --yes');
    if (!(await confirm('Turn the Chrome category on?', true))) {
      say(c.dim('nothing changed'));
      return 0;
    }
  }
  let bridge = opts.bridge;
  if (bridge === undefined) bridge = process.env.PF_CHROME_BRIDGE === '0' ? false : opts.yes || !interactive() ? true : await confirm('Also set up the Chrome bridge extension (no Automation prompt)?', true);
  const problem = recordEnabled(feature.id, null, '');
  if (problem) return fail(problem);
  say(`${c.green('✔')} the Chrome category is on`);
  if (bridge) await enableBridge({ yes: opts.yes ?? false, offline: opts.offline ?? false, chromeInstalled: true });
  const note = refreshService();
  if (note) say(c.dim(note));
  else process.stderr.write(`  ${c.dim('the switcher is part of the pulpfixer service: ')}${termLine('pf suite enable pulpfixer', c)}\n`);
  return 0;
}
