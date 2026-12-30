import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { pfHome } from '@pulpfixer/kit/constants';
import type { ScratchAction } from '@pulpfixer/kit/scratch-actions';
import type { PackageRepo } from '@pulpfixer/kit/detect/index';
import { runCmd, shellCmd } from '@pulpfixer/kit/exec';
import type { Plugin } from '@pulpfixer/kit/plugin';
import { err } from '@pulpfixer/kit/ui/palette';
import { confirm } from '@pulpfixer/kit/ui/prompt';
import { badge } from '@pulpfixer/kit/ui/text';
import { exists, readJson } from '@pulpfixer/kit/util';
import { registerPluginContributions, validatePlugin } from './loader.js';

/**
 * The pipe or query package pf is running inside. Loaded only for the menu, `pf actions`, `pf list`
 * and that package's own command, and only after the checkout is trusted. Its commands replace an
 * installed or built-in plugin of the same name.
 */
export interface OwnPackage {
  plugin: Plugin;
  repo: PackageRepo;
  /** Real path of the checkout, the key in `~/.pf/own-trust.json`. */
  dir: string;
}

let current: OwnPackage | null = null;

/** The checkout's own plugin, when this process loaded one. */
export const ownPlugin = (): OwnPackage | null => current;

/** Drop it. Tests start from a clean process. */
export function resetOwnPlugin(): void {
  current = null;
}

/** The own plugin when `root` is the checkout it was loaded from. */
export function ownFor(root: string | undefined): OwnPackage | null {
  if (!current || !root) return null;
  try {
    return fs.realpathSync(root) === current.dir ? current : null;
  } catch {
    return null;
  }
}

const trustFile = (): string => path.join(pfHome(), 'own-trust.json');

function trustedPaths(): string[] {
  const doc = readJson<{ paths?: unknown }>(trustFile());
  return Array.isArray(doc?.paths) ? doc.paths.filter((p): p is string => typeof p === 'string') : [];
}

/** True when this checkout was trusted, by a confirmation or by `pf repo`. */
export function isTrusted(dir: string): boolean {
  try {
    return trustedPaths().includes(fs.realpathSync(dir));
  } catch {
    return false;
  }
}

/** Remember a checkout (its real path) as trusted to run. `pf repo` does this. */
export function trustCheckout(dir: string): void {
  const real = fs.realpathSync(dir);
  const paths = trustedPaths();
  if (paths.includes(real)) return;
  const file = trustFile();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ paths: [...paths, real] }, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Load the checkout's plugin only for the menu, `pf list`, `pf actions` and the package's own command.
 * Anything else (`pf update`, `pf versions`, ...) never imports the repo.
 */
export function shouldLoadOwn(command: string | undefined, repo: PackageRepo | null): boolean {
  if (!repo) return false;
  if (!command || command === 'menu' || command === 'list' || command === 'ask' || command === 'actions') return true;
  return command === repo.name;
}

const kindWord = (repo: PackageRepo): string => (repo.kind === 'pipe' ? 'pipe package' : 'query package');

const note = (line: string): void => void process.stderr.write(`${err().dim(line)}\n`);
const warn = (line: string): void => void process.stderr.write(`${badge.warning(line, err())}\n`);

function latestMtime(dir: string): number {
  let max = 0;
  const walk = (d: string): void => {
    let ents: fs.Dirent[];
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        try {
          const m = fs.statSync(p).mtimeMs;
          if (m > max) max = m;
        } catch {
          // a file that vanished mid-walk is not a reason to rebuild
        }
      }
    }
  };
  walk(dir);
  return max;
}

/** The built entry is missing, or a file under the source directory is newer than it. */
export function needsBuild(repo: PackageRepo): boolean {
  const entry = path.join(repo.dir, repo.entry);
  if (!exists(entry)) return true;
  const src = path.join(repo.dir, repo.srcDir);
  if (!exists(src)) return false;
  try {
    return latestMtime(src) > fs.statSync(entry).mtimeMs;
  } catch {
    return true;
  }
}

/** `pnpm run build` when the repo uses pnpm, else yarn or npm. Null when there is no build script. */
function buildLine(repo: PackageRepo): string | null {
  const script = readJson<{ scripts?: { build?: unknown } }>(repo.dir, 'package.json')?.scripts?.build;
  if (typeof script !== 'string' || !script.trim()) return null;
  if (exists(repo.dir, 'pnpm-lock.yaml') || exists(repo.dir, 'pnpm-workspace.yaml')) return 'pnpm run build';
  if (exists(repo.dir, 'yarn.lock')) return 'yarn build';
  return 'npm run build';
}

/**
 * Import this checkout's own build as a plugin, after the user has trusted it. Rebuilds when `dist`
 * is missing or older than `src` (shown, and skipped under `--dry-run`). A failure is a warning and
 * no plugin: pf keeps working without the repo's commands.
 */
export async function loadOwnPackage(repo: PackageRepo, opts: { dryRun?: boolean } = {}): Promise<Plugin | null> {
  current = null;
  const word = kindWord(repo);
  let dir: string;
  try {
    dir = fs.realpathSync(repo.dir);
  } catch {
    return null;
  }
  if (!isTrusted(dir)) {
    const tty = Boolean(process.stdin.isTTY && process.stderr.isTTY);
    if (!tty) {
      note(`${word} ${repo.packageName}: not loaded (no terminal to confirm). Run pf repo here, or run pf in a terminal.`);
      return null;
    }
    const ok = await confirm(`Run this repo's ${repo.packageName} build?`);
    if (!ok) {
      note(`${word} ${repo.packageName}: not loaded`);
      return null;
    }
    trustCheckout(dir);
  }

  const entry = path.join(repo.dir, repo.entry);
  if (needsBuild(repo)) {
    const line = buildLine(repo);
    if (!line) {
      if (!exists(entry)) {
        warn(`${repo.packageName} has no build script and no build to load`);
        return null;
      }
      warn(`${repo.packageName} is newer than its build and has no build script; using the build that is there`);
    } else {
      const code = await runCmd(shellCmd(line, repo.dir), { base: repo.dir, dryRun: opts.dryRun });
      if (opts.dryRun && !exists(entry)) {
        warn(`${repo.packageName} is not built, so this checkout was not loaded`);
        return null;
      }
      if (!opts.dryRun && code !== 0) {
        warn(`could not build ${repo.packageName} (exit ${code}); this checkout was not loaded`);
        return null;
      }
    }
  }

  if (!exists(entry)) {
    warn(`${repo.packageName} has no build at ${repo.entry}`);
    return null;
  }
  try {
    const mod = (await import(pathToFileURL(entry).href)) as unknown;
    const checked = validatePlugin(mod);
    if (typeof checked === 'string') {
      warn(`${repo.packageName} did not load: ${checked}`);
      return null;
    }
    registerPluginContributions([checked]);
    current = { plugin: checked, repo, dir };
    note(`${word} ${repo.packageName}: using this checkout`);
    return checked;
  } catch (e) {
    warn(`${repo.packageName} did not load: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    return null;
  }
}

const actionPlugins = new Map<string, Plugin>();

/** What pf hands a bundle that exports a function: the APIs pipe and query packages import. */
export interface ActionApi {
  /** `@pulpfixer/plugin-io/api`: `definePipes`, `from`, `memorySource`, ... */
  io: typeof import('@pulpfixer/plugin-io/api');
  /** `@pulpfixer/plugin-db/api`: `defineQueries`, `sql`, `dbSource`, `dbSink`, ... */
  db: typeof import('@pulpfixer/plugin-db/api');
  /** `@pulpfixer/plugin-csv/api`: `csvSource`, `csvSink`. */
  csv: typeof import('@pulpfixer/plugin-csv/api');
  /** `@pulpfixer/plugin-pdf/api`: `pdfSource`, `pdfSink`, `PdfDoc`. */
  pdf: typeof import('@pulpfixer/plugin-pdf/api');
  /** `@pulpfixer/plugin-excel/api`: `excelSource`, `excelSink`. */
  excel: typeof import('@pulpfixer/plugin-excel/api');
  /** `@pulpfixer/plugin-s3/api`: `s3Source`, `s3Sink`. */
  s3: typeof import('@pulpfixer/plugin-s3/api');
  /** `@pulpfixer/plugin-mxstudio/api`: `mxSource`, `mxSink`, `rows`. */
  mx: typeof import('@pulpfixer/plugin-mxstudio/api');
}

async function actionApi(): Promise<ActionApi> {
  const [io, db, csv, pdf, excel, s3, mx] = await Promise.all([
    import('@pulpfixer/plugin-io/api'),
    import('@pulpfixer/plugin-db/api'),
    import('@pulpfixer/plugin-csv/api'),
    import('@pulpfixer/plugin-pdf/api'),
    import('@pulpfixer/plugin-excel/api'),
    import('@pulpfixer/plugin-s3/api'),
    import('@pulpfixer/plugin-mxstudio/api'),
  ]);
  return { io, db, csv, pdf, excel, s3, mx };
}

/**
 * Import a scratch action's bundle (a module that default-exports a Plugin of pipes and/or queries), after the
 * user has trusted its folder: the same confirmation as a pipe or query checkout, kept in `own-trust.json`
 * by the folder's real path. Without a terminal an untrusted folder is refused. A failure is a warning
 * and null, never an exception. The plugin's database drivers and IO adapters are registered.
 */
export async function loadActionPackage(action: ScratchAction): Promise<Plugin | null> {
  const cached = actionPlugins.get(action.dir);
  if (cached) return cached;
  const label = `scratch action ${action.name}`;
  const entryRel = action.manifest.package?.entry;
  if (!entryRel) {
    warn(`${label} is a script, not a bundle`);
    return null;
  }
  let dir: string;
  let entry: string;
  try {
    dir = fs.realpathSync(action.dir);
    entry = fs.realpathSync(path.join(dir, entryRel));
  } catch {
    warn(`${label}: ${entryRel} does not exist`);
    return null;
  }
  // A link inside the folder must not lead the import somewhere else.
  if (entry !== dir && !entry.startsWith(dir + path.sep)) {
    warn(`${label}: ${entryRel} leads outside the action folder`);
    return null;
  }
  if (!isTrusted(dir)) {
    const tty = Boolean(process.stdin.isTTY && process.stderr.isTTY);
    if (!tty) {
      note(`${label}: not loaded (no terminal to confirm). Run it once in a terminal to trust ${dir}.`);
      return null;
    }
    if (!(await confirm(`Run the code in ${dir}?`))) {
      note(`${label}: not loaded`);
      return null;
    }
    trustCheckout(dir);
  }
  try {
    const mod = (await import(pathToFileURL(entry).href)) as { default?: unknown };
    // The module exports a Plugin, or a function that gets pf's own APIs and returns one: a folder under
    // ~/.pf has no node_modules to import `definePipes` from.
    const made = typeof mod.default === 'function' ? await (mod.default as (api: ActionApi) => unknown)(await actionApi()) : mod.default;
    const checked = validatePlugin({ default: made });
    if (typeof checked === 'string') {
      warn(`${label} did not load: ${checked}`);
      return null;
    }
    registerPluginContributions([checked]);
    actionPlugins.set(action.dir, checked);
    return checked;
  } catch (e) {
    warn(`${label} did not load: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`);
    return null;
  }
}

/** Forget imported action bundles (tests start clean). */
export function resetActionPlugins(): void {
  actionPlugins.clear();
}
