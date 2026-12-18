import { spawn } from 'node:child_process';
import { readCatalog } from '@pulpfixer/kit/run-catalog';
import { catalogKey, type CatalogResult, type CommandDoc, type LibraryDoc, type LibraryImportedDoc, type LibraryRepoDoc, type LibraryScratchDoc, type BrowseSources } from './model.js';

/**
 * Where the `pf io` browser gets its data: `pf` subprocesses, so plugin-io never imports core, plugin-db or a
 * pipe package. `pf sdk library --json` says what exists (scratch actions, scratch repos, imported packages) and
 * `pf <package> list --json` what a pipe or query package holds. Subprocess output is read as data, never run.
 */

/** Run `argv` in `cwd` with no input and collect its output. Never throws: a failure is `code` -1 and the reason in `stderr`. */
export type Capture = (argv: readonly string[], cwd: string) => Promise<{ code: number; stdout: string; stderr: string }>;

const MAX_OUT = 8 * 1024 * 1024;
const TIMEOUT_MS = 30_000;

/** The `pf` that is running, as an argv prefix: the same node, flags and entry file. */
export function selfArgv(): string[] {
  return [process.execPath, ...process.execArgv, process.argv[1] ?? ''];
}

export const capture: Capture = (argv, cwd) =>
  new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const finish = (code: number): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const [cmd, ...args] = argv;
    const child = spawn(cmd!, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1', PF_UI: 'plain' } });
    const timer = setTimeout(() => {
      stderr += 'timed out';
      child.kill('SIGKILL');
    }, TIMEOUT_MS);
    child.stdout.setEncoding('utf8').on('data', (d: string) => {
      if (stdout.length < MAX_OUT) stdout += d;
    });
    child.stderr.setEncoding('utf8').on('data', (d: string) => {
      if (stderr.length < 4096) stderr += d;
    });
    child.on('error', (e) => {
      stderr += e.message;
      finish(-1);
    });
    child.on('close', (code) => finish(code ?? -1));
  });

const isObj = (x: unknown): x is Record<string, unknown> => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
const str = (x: unknown): string | null => (typeof x === 'string' ? x : null);

const words = (x: unknown): string[] | undefined => (Array.isArray(x) && x.length && x.every((w) => typeof w === 'string') ? (x as string[]) : undefined);

/** One scratch action of the library JSON, with the tools of a toolset under it (depth limited: a damaged file cannot recurse forever). */
function scratchDoc(s: Record<string, unknown>, name: string, dir: string, depth = 0): LibraryScratchDoc {
  const path = words(s.path);
  const kids = depth < 4 && Array.isArray(s.children) ? s.children.filter(isObj).flatMap((k) => (str(k.name) && str(k.dir) ? [scratchDoc(k, str(k.name)!, str(k.dir)!, depth + 1)] : [])) : [];
  return {
    name,
    dir,
    scope: s.scope === 'repo' ? 'repo' : 'global',
    kind: str(s.kind) ?? 'script',
    summary: str(s.summary) ?? '',
    entry: str(s.entry),
    ...(path ? { path } : {}),
    ...(kids.length ? { children: kids } : {}),
  };
}

function commandDoc(c: Record<string, unknown>): CommandDoc {
  const argv = words(c.argv);
  const toolset = str(c.toolset);
  return { name: str(c.name)!, summary: str(c.summary) ?? '', ...(argv ? { argv } : {}), ...(toolset ? { toolset } : {}) };
}

/** The parts of `pf sdk library --json` the browser uses, checked lightly (it is our own subprocess). */
export function parseLibrary(text: string): LibraryDoc | null {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(doc) || doc.schema !== 1) return null;
  const list = (k: string): Record<string, unknown>[] => (Array.isArray(doc[k]) ? (doc[k] as unknown[]).filter(isObj) : []);
  const scratches: LibraryScratchDoc[] = [];
  for (const s of list('scratches')) {
    const name = str(s.name);
    const dir = str(s.dir);
    if (!name || !dir) continue;
    scratches.push(scratchDoc(s, name, dir));
  }
  const imported: LibraryImportedDoc[] = [];
  for (const p of list('imported')) {
    const name = str(p.name);
    const pkg = str(p.package);
    if (!name || !pkg) continue;
    imported.push({ name, package: pkg, version: str(p.version) ?? '', kind: str(p.kind) ?? '', dir: str(p.dir) ?? '', loaded: p.loaded !== false, error: str(p.error) });
  }
  const repos: LibraryRepoDoc[] = [];
  for (const r of list('repos')) {
    const name = str(r.name);
    const dir = str(r.dir);
    if (!name || !dir) continue;
    const commands = (Array.isArray(r.commands) ? r.commands : []).filter(isObj).flatMap((c) => (str(c.name) ? [commandDoc(c)] : []));
    repos.push({ name, dir, current: r.current === true, kind: r.kind === 'pipes' || r.kind === 'queries' ? r.kind : 'commands', package: str(r.package), commands });
  }
  return { scratches, imported, repos };
}

/** What `pf <command> list --json` said, as a catalog or the reason it did not. */
export async function readPackageCatalog(run: Capture, pf: readonly string[], command: string, cwd: string, checkout = false): Promise<CatalogResult> {
  const r = await run([...pf, command, 'list', '--json'], cwd);
  if (r.code === 0) {
    const cat = readCatalog(r.stdout);
    if (cat) return { ok: true, kind: cat.kind, items: cat.items, ...(cat.sagas.length ? { sagas: cat.sagas } : {}) };
  }
  const why = r.stderr.split('\n').map((l) => l.trim()).find((l) => l && !/^pf v\d/.test(l)) ?? '';
  return { ok: false, error: `could not read its list${why ? `: ${why.slice(0, 120)}` : ''}${checkout ? ' (a checkout has to be trusted: run pf once inside it)' : ''}` };
}

export interface LoadOptions {
  cwd: string;
  /** The repo `pf io` runs in. */
  here: BrowseSources['here'];
  pf?: readonly string[];
  run?: Capture;
}

/** Run `jobs` at most `limit` at a time. */
async function pool<T>(jobs: (() => Promise<T>)[], limit: number): Promise<T[]> {
  const results: T[] = new Array(jobs.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < jobs.length) {
      const n = next++;
      results[n] = await jobs[n]!();
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, jobs.length) }, worker));
  return results;
}

/** Read the library and every catalog the items need. */
export async function loadSources(o: LoadOptions): Promise<BrowseSources> {
  const run = o.run ?? capture;
  const pf = o.pf ?? selfArgv();
  const lib = await run([...pf, 'sdk', 'library', '--json'], o.cwd);
  const library = lib.code === 0 ? parseLibrary(lib.stdout) : null;

  const wanted: { key: string; command: string; cwd: string; checkout: boolean }[] = [];
  const want = (command: string, cwd: string | null, checkout = false): void => {
    const key = catalogKey(cwd, command);
    if (!wanted.some((w) => w.key === key)) wanted.push({ key, command, cwd: cwd ?? o.cwd, checkout });
  };
  if (o.here?.pkg) want(o.here.pkg, o.here.root, true);
  for (const s of library?.scratches ?? []) if (s.kind !== 'script' && s.kind !== 'toolset') want(s.name, null);
  for (const r of library?.repos ?? []) if (!r.current && r.package) want(r.package, r.dir, true);
  for (const p of library?.imported ?? []) if ((p.kind === 'pipes' || p.kind === 'queries') && p.loaded) want(p.name.replace(/^(pipe|query)-/, ''), null);

  const done = await pool(
    wanted.map((w) => async () => [w.key, await readPackageCatalog(run, pf, w.command, w.cwd, w.checkout)] as const),
    4,
  );
  return { here: o.here, library, catalogs: new Map(done) };
}
