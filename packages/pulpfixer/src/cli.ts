import { allCommands, findCommand } from './commands/index.js';
import { GROUPS } from '@pulpfixer/kit/types';
import { buildContext, type Context } from '@pulpfixer/kit/context';
import { SHORTCUTS } from './commands/shortcuts.js';
import { reservedWith, shortcutSet } from './shortcutconfig.js';
import { runConfigured } from './userrun.js';
import { suggestCreate } from './unknown.js';
import { runDevCycle } from './devcycle.js';
import { localRoot, runLocalMenu } from './local.js';
import { printList, runCustomPath, runMenu } from './menu.js';
import { printBanner } from '@pulpfixer/kit/ui/banner';
import { printLost } from '@pulpfixer/kit/ui/lost';
import { printActionArt } from './art/index.js';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badge, h2, promptLine, termLine } from '@pulpfixer/kit/ui/text';
import { detectPackageRepo } from '@pulpfixer/kit/detect/index';
import { BUILTIN_PLUGINS } from './plugins/index.js';
import { loadInstalledPlugins, registerPluginContributions } from './plugins/loader.js';
import { loadOwnPackage, shouldLoadOwn } from './plugins/own.js';
import { installDbDriver } from './plugins/manage.js';
import { setDbDriverInstaller } from '@pulpfixer/kit/db';
import { cachedLatest, refreshInBackground } from './update/check.js';
import { buildStack, version } from '@pulpfixer/kit/version';

const NO_UPDATE_CHECK = new Set(['update', 'setup', 'uninstall', 'doctor', 'mcp']);

export function helpText(ctx?: Context): string {
  const c = out();
  const lines: string[] = [];
  lines.push(`${h2('Usage', c)}  ${termLine('pf [command] [args]', c)}`);
  lines.push(c.dim('        pf with no command opens the menu for the current repo (or a fallback menu outside one)'));
  // Commands stay grouped by category, separated by a blank line, without the category names.
  // Shortcuts get their own section below, not a line each among the commands.
  const shortNames = new Set(SHORTCUTS.flatMap((s) => s.names));
  // With a context the shortcuts you and this repo defined are listed too, marked by where they come from.
  const shortcuts = ctx ? shortcutSet(ctx, reservedWith(allCommands().map((x) => x.name))).list : SHORTCUTS;
  const mark = (o: string | undefined) => (o === 'repo' ? '  (repo)' : o === 'user' ? '  (yours)' : o === 'action' ? '  (action)' : '');
  const cmds = allCommands().filter((cmd) => !cmd.hidden && !shortNames.has(cmd.name));
  for (const g of GROUPS) {
    const inGroup = cmds.filter((cmd) => cmd.group === g);
    if (!inGroup.length) continue;
    lines.push('');
    const width = Math.max(...inGroup.map((x) => x.usage.length));
    for (const cmd of inGroup) lines.push(`  ${termLine(cmd.usage, c)}${' '.repeat(width - cmd.usage.length)}  ${cmd.summary}`);
  }
  const shorts = shortcuts.flatMap((s) => s.names.map((name) => ({ name, full: `pf ${s.target.join(' ')}`, origin: s.origin })));
  if (shorts.length) {
    lines.push('', h2('Shortcuts', c));
    const width = Math.max(...shorts.map((s) => `pf ${s.name}`.length));
    for (const s of shorts) {
      const short = `pf ${s.name}`;
      lines.push(`  ${termLine(short, c)}${' '.repeat(width - short.length)}  ${c.dim('=')} ${termLine(s.full, c)}${c.dim(mark(s.origin))}`);
    }
    lines.push(c.dim('  Extra args pass through: pf ds --dry-run. Make your own: pf shortcut add <name> <command>'));
  }
  lines.push(
    '',
    h2('Options', c),
    `  ${c.cyan('-h, --help')}       Show this help (or a command's usage: ${termLine('pf <command> --help', c)})`,
    `  ${c.cyan('-v, --version')}    Print the version`,
    `  ${c.cyan('-n, --dry-run')}    On commands that run something: print it instead`,
    `  ${c.cyan('--')}               Everything after it goes to the underlying command: ${termLine('pf dev -- --port 4000', c)}`,
    '',
    h2('Environment', c),
    `  ${c.green('NO_COLOR=1')}            Turn colors off (${c.green('FORCE_COLOR=1')} forces them on)`,
    `  ${c.green('PF_HOME=')}${c.blue('<dir>')}         Where pf keeps config and state (default ~/.pf)`,
    `  ${c.green('PF_NO_UPDATE_CHECK=1')}  Skip the daily background update check`,
    `  ${c.green('PF_NO_TRAVOLTA=1')}      Don't draw confused Travolta on unknown commands and errors`,
    '',
    c.dim('Repo commands come from pulpfixer.json, package scripts, Makefile/justfile targets and stack defaults.'),
  );
  return lines.join('\n');
}

/** The big logo is for the menu and the pages people read; everything else stays one quiet line. */
const LOGO_COMMANDS = new Set(['menu', 'about', 'help', '-h', '--help']);

export function wantsLogo(first: string | undefined): boolean {
  return first === undefined || LOGO_COMMANDS.has(first);
}

function suggest(name: string, ctx: Context): string[] {
  const names = [...allCommands().map((x) => x.name), ...Object.keys(ctx.config.commands), ...Object.keys(ctx.config.toolsets ?? {})];
  return names.filter((n) => n.startsWith(name.slice(0, 2)) || n.includes(name) || name.includes(n)).slice(0, 4);
}

export async function main(argv: string[]): Promise<number> {
  const ctx = buildContext();
  const first = argv[0];
  registerPluginContributions(BUILTIN_PLUGINS, true);
  await loadInstalledPlugins(BUILTIN_PLUGINS.map((p) => p.name));
  setDbDriverInstaller(installDbDriver);
  // Set by the ./pf launcher. Read it once and drop it so commands pf starts (a global pf) don't inherit it.
  const local = localRoot();
  delete process.env.PF_LOCAL;

  printBanner(
    {
      version: ctx.version,
      ...(buildStack() ? { stack: buildStack()! } : {}),
      ...(local ? { local: true } : {}),
      ...(ctx.repo ? { repo: ctx.repo.name, stacks: ctx.stacks.map((s) => s.label) } : {}),
      ...(cachedLatest() ? { latest: cachedLatest()! } : {}),
    },
    { logo: wantsLogo(first) },
  );
  // A pipe or query checkout contributes its own commands. Only the menu, the list, actions and that
  // command import it; everything else never runs the repo's code.
  const ownRepo = ctx.repo ? detectPackageRepo(ctx.repo.root) : null;
  if (shouldLoadOwn(first, ownRepo)) {
    await loadOwnPackage(ownRepo!, { dryRun: argv.includes('--dry-run') || argv.includes('-n') });
  }
  if (!first || !NO_UPDATE_CHECK.has(first)) refreshInBackground();

  if (!first) return local ? runLocalMenu(local) : runMenu(ctx);
  if (first === '-v' || first === '--version' || first === 'version') {
    process.stdout.write(version() + '\n');
    return 0;
  }
  if (first === '-h' || first === '--help' || first === 'help') {
    process.stdout.write(helpText(ctx) + '\n');
    return 0;
  }
  if (first === 'list' || first === 'ask') {
    printList(ctx);
    return 0;
  }
  if (first === 'menu') return local ? runLocalMenu(local) : runMenu(ctx);
  // The dev cycle belongs to the pulpfixer checkout: ./pf runs it for its own root, the global pf
  // finds the checkout from the current directory (commands/cycle.ts) and refuses elsewhere.
  if ((first === 'cycle' || first === 'c') && local) return runDevCycle(local, argv.slice(1));

  const rest = argv.slice(1);
  const cmd = findCommand(first);
  if (cmd) {
    const beforeDashes = rest.slice(0, rest.indexOf('--') === -1 ? rest.length : rest.indexOf('--'));
    const passthrough = cmd.name === 'ver';
    if (!passthrough && (beforeDashes.includes('-h') || beforeDashes.includes('--help'))) {
      process.stdout.write(`${out().bold(cmd.summary)}\n  ${promptLine(cmd.usage)}\n`);
      return 0;
    }
    printActionArt(cmd.name, rest);
    return cmd.run(ctx, rest);
  }
  const custom = await runCustomPath(ctx, argv);
  if (custom !== null) return custom;
  // Your shortcuts, the repo's shortcuts and scratch actions come after everything pf itself has.
  const configured = await runConfigured(ctx, first, rest);
  if (configured !== null) return configured;

  const c = err();
  const near = suggest(first, ctx);
  printLost();
  process.stderr.write(
    `${badge.error(`unknown command "${first}".${near.length ? ` Did you mean: ${near.map((n) => c.bold(c.green(n))).join(', ')}?` : ''}`, c)}\n` +
      `Run ${termLine('pf list', c)} for what is available here, or ${termLine('pf help', c)}.\n`,
  );
  // Travolta has had his say; now offer to make the name real (a shortcut or a scratch action).
  const made = await suggestCreate(ctx, first);
  return made ?? 2;
}
