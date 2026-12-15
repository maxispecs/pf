import type { Command } from '@pulpfixer/kit/types';
import { shortHome } from '@pulpfixer/kit/suite-settings';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag } from '@pulpfixer/kit/util';
import { chromeDriverInfo, driverDetail } from '../chromebridge.js';
import { featureRecorded } from '../suitestate.js';
import { installService, openServiceWindow, repairService, restartService, serviceStatus, signService, uninstallService } from '../service/install.js';

const USAGE = `Usage:
  pf service [status] [--json]           is the pulpfixer service installed and running, and its modules
  pf service install [--yes] [--dry-run] compile the service (needs the Xcode command line tools) and start it at login
  pf service uninstall [--yes] [--dry-run]
                                         stop the service and remove it
  pf service open                        show the Settings window (starts the service first when it is not running)
  pf service restart                     restart it (reads its config again)
  pf service sign [--renew] [--yes] [--dry-run]
                                         sign it with a stable local certificate (made once; macOS asks once for Touch ID
                                         or your password to trust it), so rebuilds keep its permissions; --renew makes a new one
  pf service repair [--yes] [--dry-run]  the permission shows on in System Settings but the service is refused: clear the
                                         stale entry, restart, and let the app ask once to control Google Chrome`;

function problem(message: string, code = 1): number {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  return code;
}

/** How the Chrome category reads Chrome (additive in `--json`): only once `pf suite enable chrome` was run. */
function chromeStatus(): { driver: string; setting: string; bridge: { staged: string | null; connected: number; loadedIn: string[] } } | null {
  if (!featureRecorded('chrome')) return null;
  const i = chromeDriverInfo();
  return { driver: i.driver, setting: i.setting, bridge: { staged: i.staged, connected: i.connected, loadedIn: i.loadedIn } };
}

function runStatus(json: boolean): number {
  const s = serviceStatus();
  if (json) {
    process.stdout.write(
      JSON.stringify(
        { supported: s.supported, installed: s.installed, running: s.running, app: s.paths.app, modules: s.modules, legacy: s.legacy, signing: s.signing, ...(chromeStatus() ? { chrome: chromeStatus() } : {}) },
        null,
        2,
      ) + '\n',
    );
    return 0;
  }
  const c = out();
  const w = (line: string) => process.stdout.write(line + '\n');
  if (!s.supported) {
    w(c.dim('the pulpfixer service is for macOS only'));
    return 0;
  }
  w(`${c.bold('pulpfixer service')}  ${s.installed ? (s.running ? c.green('running') : c.yellow('installed, not running')) : c.dim('not installed')}`);
  if (s.installed) w(`  app      ${c.dim(shortHome(s.paths.app))}`);
  if (s.installed) {
    const how = s.signing === 'adhoc' ? c.yellow('ad hoc (permissions reset on rebuild: pf service sign)') : c.dim(s.signing === 'custom' ? 'your identity' : 'local certificate');
    w(`  signing  ${how}`);
  }
  if (featureRecorded('chrome')) w(`  chrome   ${c.dim(driverDetail())}`);
  w(`  modules`);
  for (const m of s.modules) w(`    ${c.bold(m.id)}  ${c.dim(m.summary)}${m.id === 'switcher' ? `  ${c.dim('hotkey')} ${s.hotkey}` : ''}`);
  if (s.legacy.length) w(c.yellow('  an old window switcher helper is still installed: ') + termLine('pf service install', c) + c.dim(' replaces it'));
  if (!s.installed && !s.legacy.length) w(c.dim('  install: ') + termLine('pf service install', c));
  return 0;
}

export const serviceCommand: Command = {
  name: 'service',
  summary: 'The pulpfixer background service: a menu bar app that runs modules such as the window switcher (macOS)',
  group: 'Tools',
  usage: 'pf service [status [--json] | install [--yes] [--dry-run] | uninstall [--yes] [--dry-run] | open | restart | sign [--renew] [--yes] [--dry-run] | repair [--yes] [--dry-run]]',
  async run(_ctx, args) {
    const rest = [...args];
    const json = takeFlag(rest, '--json');
    const yes = takeFlag(rest, '--yes', '-y');
    const dryRun = takeFlag(rest, '--dry-run', '-n');
    const renew = takeFlag(rest, '--renew');
    const sub = rest.shift() ?? 'status';
    const known = ['status', 'install', 'uninstall', 'open', 'restart', 'sign', 'repair'];
    if (!known.includes(sub)) return problem(`unknown subcommand "${sub}"\n${USAGE}`, 2);
    const extra = rest.find((a) => a.startsWith('-')) ?? rest[0];
    if (extra !== undefined) return problem(`unexpected "${extra}"\n${USAGE}`, 2);
    switch (sub) {
      case 'status':
        return runStatus(json);
      case 'install':
        return installService({ yes, dryRun });
      case 'uninstall':
        return uninstallService({ yes, dryRun });
      case 'open':
        return openServiceWindow();
      case 'sign':
        return signService({ yes, dryRun, renew });
      case 'repair':
        return repairService({ yes, dryRun });
      default:
        return restartService();
    }
  },
};
