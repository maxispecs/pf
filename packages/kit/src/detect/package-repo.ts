import path from 'node:path';
import { readJson } from '../util.js';

export type PackageKind = 'pipe' | 'query';

/**
 * A checkout whose package is a pipe or query package (`@pulpfixer/pipe-<name>`, `@pulpfixer/query-<name>`).
 * `name` is the pf command (`kitsdna`); `entry` is the built file the same way `entryOf` picks it.
 */
export interface PackageRepo {
  kind: PackageKind;
  /** `@pulpfixer/pipe-kitsdna`. */
  packageName: string;
  /** The command: `kitsdna`. */
  name: string;
  /** The repo root. */
  dir: string;
  /** Built entry, relative to `dir` (`./dist/index.js`). */
  entry: string;
  /** Source directory, relative to `dir` (`src`), from the `source` export when it names one. */
  srcDir: string;
}

const PACKAGE_RE = /^@pulpfixer\/(pipe|query)-([a-z][a-z0-9-]*)$/;

/** The file a package's `exports` point at: `import`, then `node`, then `default`, then `main`, else `index.js`. */
function entryFile(pkg: { exports?: unknown; main?: unknown }): string {
  const pick = (x: unknown): string | null => {
    if (typeof x === 'string') return x;
    if (x && typeof x === 'object') {
      const o = x as Record<string, unknown>;
      for (const k of ['import', 'node', 'default']) {
        const v = pick(o[k]);
        if (v) return v;
      }
    }
    return null;
  };
  const exp = pkg.exports && typeof pkg.exports === 'object' && '.' in (pkg.exports as object) ? (pkg.exports as Record<string, unknown>)['.'] : pkg.exports;
  return pick(exp) ?? (typeof pkg.main === 'string' ? pkg.main : 'index.js');
}

/** Directory of the `source` condition (`./src/index.ts` -> `src`), else `src`. */
function sourceDir(pkg: { exports?: unknown }): string {
  const dot = pkg.exports && typeof pkg.exports === 'object' && '.' in (pkg.exports as object) ? (pkg.exports as Record<string, unknown>)['.'] : null;
  const source = dot && typeof dot === 'object' ? (dot as Record<string, unknown>).source : undefined;
  if (typeof source !== 'string' || !source) return 'src';
  const dir = path.posix.dirname(source.replace(/^\.\//, ''));
  return dir === '.' ? 'src' : dir;
}

/**
 * Whether `root` is a standalone pipe or query package. Null for any other directory, including one
 * whose `package.json` is missing or whose name is not `@pulpfixer/pipe-*` or `@pulpfixer/query-*`.
 */
export function detectPackageRepo(root: string): PackageRepo | null {
  const pkg = readJson<{ name?: unknown; exports?: unknown; main?: unknown }>(root, 'package.json');
  if (!pkg || typeof pkg.name !== 'string') return null;
  const m = PACKAGE_RE.exec(pkg.name);
  if (!m) return null;
  return {
    kind: m[1] as PackageKind,
    packageName: pkg.name,
    name: m[2]!,
    dir: path.resolve(root),
    entry: entryFile(pkg),
    srcDir: sourceDir(pkg),
  };
}
