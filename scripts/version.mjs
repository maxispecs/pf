#!/usr/bin/env node
// major.minor versioning for a repo ("stack") and its sub-packages.
// Source of truth is versions.json at the repo root. Zero dependencies, Node >= 18.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Revision of this CLI, bumped whenever it changes. `--cli-version` prints it so the /ver skill
// can tell whether a repo's copy is older than the skill's. Copies without it count as 0.
const CLI_VERSION = 13;
const MANIFEST = 'versions.json';
// Events a repo can hook into through the "hooks" key of versions.json.
const HOOK_EVENTS = ['postSync', 'preCommit'];
const SKIP_DIRS = new Set([
  'node_modules', 'dist', 'build', 'out', 'coverage', 'venv', 'env', '__pycache__',
  'site-packages', 'target', 'vendor',
]);
// Directories ending in one of these are backups or leftovers and are never discovered.
const SKIP_SUFFIXES = ['.old', '.bak', '.orig'];
const PY_MAX_DEPTH = 3;
const TYPES = ['node', 'python', 'php', 'skill'];
const PARTS = ['major', 'minor'];
// Marks the interactive commit button (it shares the button hit-box list with the [+] buttons).
const COMMIT_BUTTON = '\0commit';
const EXIT_BUTTON = '\0exit';

class CliError extends Error {}

const HELP = `Usage: node scripts/version.mjs <command> [options]

With no command in a terminal, opens an interactive list: click a MINOR or MAJOR button to
bump (any key exits). After bumping, a [ Commit changed files ] button commits the files
the bumps changed (versions.json and the synced manifests, nothing else). Without a terminal (pipes, CI) or with --json it prints "list".

Commands:
  list                    Show stack and package versions, the date each was assigned,
                          and bump commands (static output)
  bump <target> <part> [<target> <part> ...]
                          Bump versions. <target> is "stack", a package path, or a
                          package name. <part> is "major" or "minor".
                          Bumping any number of packages also bumps the stack minor
                          once for this command. Each version this command changes
                          records today's date as "since".
  feature [--level <level>] <target> [<target> ...]
                          Feature packages at a level (default regular):
                            regular   first inside its own category group
                            promoted  in the block right after the stack row
                            main      on top of the list, above the stack row (any number of packages)
                          Stored as "featured" on each package of versions.json.
                          Does not change any version.
  unfeature <target> [<target> ...]
                          Take packages out of the featured levels.
  category [<name>] [--color <#hex|none>] [--remove]
                          With no name, list the categories. With a name, create the category
                          (or change its color); --remove deletes it and clears it from its
                          packages. Stored in the "categories" object of versions.json (its order
                          is the group order). Does not change any version.
  categorize <category> <target> [<target> ...]
                          Put packages in a category (create it first with "category").
  categorize --none <target> [<target> ...]
                          Take packages out of their category.
  tag <target> <text>     Label the current version of the stack or a package (for example
                          "stable"; at most 40 characters). Stored as "tag" on the entry in
                          versions.json. Does not change any version. Bumping that entry
                          drops its tag, because it described the old version.
  untag <target> [<target> ...]
                          Remove the tag of the stack or of packages.
  init                    Create versions.json from discovered packages, or add newly
                          discovered packages to an existing one. New versions record
                          today's date as "since".
  sync                    Rewrite package.json / pyproject.toml / composer.json / VERSION from versions.json

Hooks: versions.json may hold a "hooks" object with shell commands, each a string or an array.
  postSync   runs after bump and sync wrote the manifests (update extra version files here)
  preCommit  runs before the commit button's git add / git commit (formatters, pre-commit)
Files a hook changes join the commit. Commands may use {files}; env: VER_ROOT, VER_EVENT,
VER_STACK, VER_CHANGES (JSON), VER_FILES (newline separated).

Options:
  --json                  (list) machine-readable output
  --dry-run               (bump, feature, unfeature, category, categorize, tag, untag, init, sync) show changes without writing files
  --no-hooks              (bump, sync, commit button) do not run hooks
  --prune                 (init) drop packages from versions.json that no longer exist
  --color <#rgb|#rrggbb|none>
                          (category) the category color, shown in "list" and in editors
  --remove                (category) delete the category
  --none                  (categorize) clear the category of the targets
  --level <regular|promoted|main>
                          (feature) the level to feature the targets at (default regular)
  --root <dir>            repo root (default: nearest dir with versions.json, or cwd for init)
  --cli-version           print this CLI's revision number
  -h, --help              show this help

Colors are on when output is a terminal. NO_COLOR=1 disables them, FORCE_COLOR=1 forces them.
`;

// ---------- colors

function colorEnabled(stream) {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return process.env.FORCE_COLOR !== '0';
  return Boolean(stream.isTTY) && process.env.TERM !== 'dumb';
}

function palette(stream) {
  const on = colorEnabled(stream);
  const paint = (code) => (s) => (on ? `\x1b[${code}m${s}\x1b[0m` : String(s));
  return {
    bold: paint('1'), dim: paint('2'), red: paint('31'), green: paint('32'), yellow: paint('33'),
    blue: paint('34'), magenta: paint('35'), cyan: paint('36'), boldGreen: paint('1;32'), boldMagenta: paint('1;35'),
    boldCyan: paint('1;36'), boldYellow: paint('1;33'),
  };
}

const c = palette(process.stdout);
const cErr = palette(process.stderr);
// A category color (#rgb or #rrggbb) as a painter: 24-bit color on terminals that say they have it,
// else the nearest of the 256-color cube; plain text when colors are off.
function hexRgb(hex) {
  const h = hex.slice(1);
  const full = h.length === 3 ? [...h].map((x) => x + x).join('') : h;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16));
}
function hexPaint(hex, stream = process.stdout) {
  if (!hex || !colorEnabled(stream)) return String;
  const [r, g, b] = hexRgb(hex);
  const truecolor = /truecolor|24bit/i.test(process.env.COLORTERM ?? '');
  const code = truecolor
    ? `38;2;${r};${g};${b}`
    : `38;5;${16 + 36 * Math.round(r / 51) + 6 * Math.round(g / 51) + Math.round(b / 51)}`;
  return (s) => `\x1b[${code}m${s}\x1b[0m`;
}
const colorType = (type) => ({ node: c.green, python: c.blue, php: c.red, skill: c.yellow, stack: c.magenta })[type] ?? String;
const colorTarget = (target) => (target === 'stack' ? c.boldMagenta(target) : c.cyan(target));

// ---------- fs helpers

const exists = (file) => fs.existsSync(file);
const readText = (file) => fs.readFileSync(file, 'utf8');
const toPosix = (p) => p.split(path.sep).join('/');
const joinRel = (rel, name) => (rel ? `${rel}/${name}` : name);

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJson(file) {
  try {
    return JSON.parse(readText(file));
  } catch (e) {
    throw new CliError(`Cannot parse ${file}: ${e.message}`);
  }
}

function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

function listDirs(root, rel) {
  let entries;
  try {
    entries = fs.readdirSync(path.join(root, rel), { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith('.') && !SKIP_DIRS.has(e.name)
      && !SKIP_SUFFIXES.some((x) => e.name.endsWith(x)))
    .map((e) => e.name)
    .sort();
}

// ---------- versions

function parseVersion(v, where) {
  const m = /^(\d+)\.(\d+)$/.exec(String(v ?? ''));
  if (!m) throw new CliError(`Invalid version "${v}" for ${where}: expected major.minor, e.g. 1.4`);
  return { major: Number(m[1]), minor: Number(m[2]) };
}

function bumpVersion(v, part, where) {
  const { major, minor } = parseVersion(v, where);
  return part === 'major' ? `${major + 1}.0` : `${major}.${minor + 1}`;
}

// Local calendar date. `since` is the day the current version was assigned, not a timestamp,
// so versions.json stays stable across timezones and repeat bumps on the same day.
function today() {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function isCalendarDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() === month - 1 && dt.getUTCDate() === day;
}

const TAG_MAX = 40;

// The reason a tag is not valid, or null. A tag is trimmed text of 1 to TAG_MAX characters with no control characters.
function tagProblem(value) {
  if (typeof value !== 'string') return 'expected text';
  if (!value.trim() || value !== value.trim()) return 'no empty text, no leading or trailing spaces';
  if (/[\x00-\x1f\x7f]/.test(value)) return 'no control characters';
  if ([...value].length > TAG_MAX) return `at most ${TAG_MAX} characters`;
  return null;
}

function checkTag(value, where) {
  if (value == null) return;
  const problem = tagProblem(value);
  if (problem) throw new CliError(`Invalid tag for ${where} in ${MANIFEST}: ${problem}`);
}

function checkSince(value, where) {
  if (value == null) return;
  if (typeof value !== 'string' || !isCalendarDate(value)) {
    throw new CliError(`Invalid since "${value}" for ${where}: expected YYYY-MM-DD`);
  }
}

// Rewrites version and since, keeping type and any extra keys. since sits next to version.
// A "tag" labels the version it was set on, so a new version drops it.
function stampVersion(entry, version, since) {
  const next = { version, since };
  if (entry.type) next.type = entry.type;
  for (const [key, value] of Object.entries(entry)) {
    if (key === 'version' || key === 'since' || key === 'type' || key === 'tag') continue;
    next[key] = value;
  }
  return next;
}

function majorMinor(native) {
  const m = /^v?(\d+)\.(\d+)/.exec(native ?? '');
  return m ? `${Number(m[1])}.${Number(m[2])}` : null;
}

const toNative = (v) => `${v}.0`;

// ---------- package.json

function readPackageJson(dir) {
  const file = path.join(dir, 'package.json');
  return exists(file) ? readJson(file) : null;
}

// The npm keyword that tells the cellars registry which category (project tab) a package belongs to.
const CATEGORY_KEYWORD = 'cellars:category=';

// package.json text with the category keyword set (a name) or removed (null), first in "keywords"; other
// keywords are kept in order. The text is returned as is when nothing changes or it is not valid JSON.
function withCategoryKeyword(text, category) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return text;
  }
  const before = Array.isArray(data.keywords) ? data.keywords : null;
  const kept = (before ?? []).filter((k) => !(typeof k === 'string' && k.startsWith(CATEGORY_KEYWORD)));
  const keywords = category ? [`${CATEGORY_KEYWORD}${category}`, ...kept] : kept;
  if (JSON.stringify(keywords) === JSON.stringify(before ?? [])) return text;
  if (keywords.length) data.keywords = keywords;
  else delete data.keywords;
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? '  ';
  return JSON.stringify(data, null, indent) + (text.endsWith('\n') ? '\n' : '');
}

// `category` is the package's category name to hint, null to drop a hint, undefined to leave keywords alone.
function writeNodeVersion(dir, version, dryRun, category) {
  const file = path.join(dir, 'package.json');
  if (!exists(file)) return { file, status: 'missing' };
  const text = readText(file);
  const native = toNative(version);
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? '  ';
  const escaped = indent.replace(/\t/g, '\\t');
  // Only a key at exactly one indent level is the top-level "version".
  const re = new RegExp(`^(${escaped}"version"\\s*:\\s*")([^"]*)(")`, 'm');
  let next;
  if (re.test(text)) {
    next = text.replace(re, (_, pre, _old, post) => `${pre}${native}${post}`);
  } else {
    const data = JSON.parse(text);
    let out = data;
    if ('version' in data) data.version = native;
    else if ('name' in data) {
      out = {};
      for (const [k, v] of Object.entries(data)) {
        out[k] = v;
        if (k === 'name') out.version = native;
      }
    } else out = { version: native, ...data };
    next = JSON.stringify(out, null, indent);
    if (text.endsWith('\n')) next += '\n';
  }
  if (category !== undefined) next = withCategoryKeyword(next, category);
  if (next === text) return { file, status: 'unchanged' };
  if (!dryRun) writeAtomic(file, next);
  return { file, status: 'updated', version: native };
}

// ---------- pyproject.toml / setup.py

const PY_SECTIONS = ['project', 'tool.poetry'];
const SETUP_VERSION_RE = /(\bversion\s*=\s*)(["'])([^"']*)\2/;
const SETUP_NAME_RE = /\bname\s*=\s*["']([^"']*)["']/;

function scanToml(text, key) {
  const lines = text.split('\n');
  const keyRe = new RegExp(`^(\\s*${key}\\s*=\\s*)(["'])([^"']*)\\2(.*)$`);
  const hits = [];
  let section = '';
  lines.forEach((line, i) => {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?/.exec(line);
    if (header) {
      section = header[1].replace(/["'\s]/g, '');
      return;
    }
    if (!PY_SECTIONS.includes(section)) return;
    const m = keyRe.exec(line);
    if (m) hits.push({ i, prefix: m[1], quote: m[2], value: m[3], rest: m[4] });
  });
  return { lines, hits };
}

function pythonManifest(dir) {
  const pyproject = path.join(dir, 'pyproject.toml');
  if (exists(pyproject)) return { file: pyproject, kind: 'pyproject' };
  const setup = path.join(dir, 'setup.py');
  if (exists(setup)) return { file: setup, kind: 'setup.py' };
  return null;
}

function readPython(dir) {
  const m = pythonManifest(dir);
  if (!m) return { name: null, version: null };
  const text = readText(m.file);
  if (m.kind === 'pyproject') {
    return {
      name: scanToml(text, 'name').hits[0]?.value ?? null,
      version: scanToml(text, 'version').hits[0]?.value ?? null,
    };
  }
  return {
    name: SETUP_NAME_RE.exec(text)?.[1] ?? null,
    version: SETUP_VERSION_RE.exec(text)?.[3] ?? null,
  };
}

function writePythonVersion(dir, version, dryRun) {
  const m = pythonManifest(dir);
  if (!m) return { file: path.join(dir, 'pyproject.toml'), status: 'missing' };
  const text = readText(m.file);
  const native = toNative(version);
  let next;
  if (m.kind === 'pyproject') {
    const { lines, hits } = scanToml(text, 'version');
    if (!hits.length) {
      const dynamic = /^\s*dynamic\s*=[^\n]*["']version["']/m.test(text);
      return { file: m.file, status: 'skipped', reason: dynamic ? 'version is dynamic' : 'no static version field' };
    }
    for (const h of hits) lines[h.i] = `${h.prefix}${h.quote}${native}${h.quote}${h.rest}`;
    next = lines.join('\n');
  } else {
    if (!SETUP_VERSION_RE.test(text)) {
      return { file: m.file, status: 'skipped', reason: 'no literal version= argument' };
    }
    next = text.replace(SETUP_VERSION_RE, (_, pre, q) => `${pre}${q}${native}${q}`);
  }
  if (next === text) return { file: m.file, status: 'unchanged' };
  if (!dryRun) writeAtomic(m.file, next);
  return { file: m.file, status: 'updated', version: native };
}

// ---------- composer.json (PHP)

function readPhp(dir) {
  const file = path.join(dir, 'composer.json');
  if (!exists(file)) return { name: null, version: null };
  const data = readJson(file);
  return { name: data.name ?? null, version: data.version ?? null };
}

function writePhpVersion(dir, version, dryRun) {
  const file = path.join(dir, 'composer.json');
  if (!exists(file)) return { file, status: 'missing' };
  const text = readText(file);
  const native = toNative(version);
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? '    ';
  const escaped = indent.replace(/\t/g, '\\t');
  const re = new RegExp(`^(${escaped}"version"\\s*:\\s*")([^"]*)(")`, 'm');
  let next;
  if (re.test(text)) {
    next = text.replace(re, (_, pre, _old, post) => `${pre}${native}${post}`);
  } else {
    const data = JSON.parse(text);
    let out = data;
    if ('name' in data) {
      out = {};
      for (const [k, v] of Object.entries(data)) {
        out[k] = v;
        if (k === 'name') out.version = native;
      }
    } else out = { version: native, ...data };
    next = JSON.stringify(out, null, indent);
    if (text.endsWith('\n')) next += '\n';
  }
  if (category !== undefined) next = withCategoryKeyword(next, category);
  if (next === text) return { file, status: 'unchanged' };
  if (!dryRun) writeAtomic(file, next);
  return { file, status: 'updated', version: native };
}

// ---------- VERSION file (stack native copy for PHP apps)
// A single line holding major.minor, read by apps themselves (for example a Version helper).

const VERSION_FILE = 'VERSION';

function readVersionFile(dir) {
  const file = path.join(dir, VERSION_FILE);
  if (!exists(file)) return null;
  const v = readText(file).trim();
  return v || null;
}

function writeVersionFile(dir, version, dryRun) {
  const file = path.join(dir, VERSION_FILE);
  const next = `${version}\n`;
  if (exists(file) && readText(file) === next) return { file, status: 'unchanged' };
  if (!dryRun) writeAtomic(file, next);
  return { file, status: 'updated', version };
}

// ---------- SKILL.md (agent skills)
// The version lives in the frontmatter as `metadata:\n  version: "x.y.0"`.

function splitFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---(?=\r?\n|$)/.exec(text);
  return m ? { start: 4, end: 4 + m[1].length, body: m[1] } : null;
}

function skillVersionLine(lines) {
  const at = lines.findIndex((l) => /^metadata\s*:\s*$/.test(l));
  if (at < 0) return { at: -1, line: -1 };
  let last = at;
  for (let i = at + 1; i < lines.length && /^[ \t]+\S/.test(lines[i]); i++) {
    last = i;
    if (/^[ \t]+version\s*:/.test(lines[i])) return { at, line: i, last };
  }
  return { at, line: -1, last };
}

function readSkill(dir) {
  const file = path.join(dir, 'SKILL.md');
  if (!exists(file)) return { name: null, version: null };
  const fm = splitFrontmatter(readText(file));
  if (!fm) return { name: null, version: null };
  const lines = fm.body.split(/\r?\n/);
  const name = lines.map((l) => /^name\s*:\s*(.+?)\s*$/.exec(l)?.[1]).find(Boolean) ?? null;
  const { line } = skillVersionLine(lines);
  const raw = line >= 0 ? /version\s*:\s*(.+?)\s*$/.exec(lines[line])?.[1] : null;
  return { name: name && unquote(name), version: raw ? unquote(raw) : null };
}

function writeSkillVersion(dir, version, dryRun) {
  const file = path.join(dir, 'SKILL.md');
  if (!exists(file)) return { file, status: 'missing' };
  const text = readText(file);
  const fm = splitFrontmatter(text);
  if (!fm) return { file, status: 'skipped', reason: 'no YAML frontmatter' };
  const native = toNative(version);
  const nl = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = fm.body.split(/\r?\n/);
  const { at, line, last } = skillVersionLine(lines);
  const entry = `  version: "${native}"`;
  if (line >= 0) lines[line] = lines[line].replace(/^([ \t]+)version\s*:.*$/, `$1version: "${native}"`);
  else if (at >= 0) lines.splice(last + 1, 0, entry);
  else lines.push('metadata:', entry);
  const next = text.slice(0, fm.start) + lines.join(nl) + text.slice(fm.end);
  if (next === text) return { file, status: 'unchanged' };
  if (!dryRun) writeAtomic(file, next);
  return { file, status: 'updated', version: native };
}

// ---------- native manifest dispatch

function readNative(root, rel, type) {
  const dir = path.join(root, rel);
  if (type === 'python') return readPython(dir);
  if (type === 'skill') return readSkill(dir);
  if (type === 'php') return readPhp(dir);
  const pkg = readPackageJson(dir);
  return { name: pkg?.name ?? null, version: pkg?.version ?? null };
}

// A node package also gets its category as a keyword (`categoryHint(manifest, rel)`), which cellars turns
// into a project tab when the package is published. Other package types have no such hint.
function syncPackage(root, rel, type, version, dryRun, category) {
  const dir = path.join(root, rel);
  if (type === 'skill') return writeSkillVersion(dir, version, dryRun);
  if (type === 'php') return writePhpVersion(dir, version, dryRun);
  return type === 'python' ? writePythonVersion(dir, version, dryRun) : writeNodeVersion(dir, version, dryRun, category);
}

// The category to hint for a package: its category when the manifest defines it, else null (no hint).
function categoryHint(manifest, rel) {
  const name = manifest.packages[rel]?.category;
  return typeof name === 'string' && manifest.categories && Object.prototype.hasOwnProperty.call(manifest.categories, name) ? name : null;
}

// The root VERSION file is a stack manifest when it exists, or when the repo is a PHP app
// (root composer.json) with no package.json to hold the version.
function usesVersionFile(root) {
  if (exists(path.join(root, VERSION_FILE))) return true;
  return exists(path.join(root, 'composer.json')) && !exists(path.join(root, 'package.json'));
}

function syncStack(root, version, dryRun) {
  const results = [];
  if (exists(path.join(root, 'package.json'))) results.push(writeNodeVersion(root, version, dryRun));
  if (pythonManifest(root)) {
    const r = writePythonVersion(root, version, dryRun);
    // A root pyproject without a version (e.g. a uv workspace root) is not a stack manifest.
    if (r.status !== 'skipped') results.push(r);
  }
  if (usesVersionFile(root)) results.push(writeVersionFile(root, version, dryRun));
  return results;
}

function stackNativeVersions(root) {
  const out = [];
  const pkg = readPackageJson(root);
  if (pkg?.version) out.push({ file: 'package.json', version: pkg.version });
  const py = pythonManifest(root);
  if (py) {
    const { version } = readPython(root);
    if (version) out.push({ file: path.basename(py.file), version });
  }
  const fileVersion = readVersionFile(root);
  if (fileVersion) out.push({ file: VERSION_FILE, version: fileVersion });
  return out;
}

function stackName(root) {
  return readPackageJson(root)?.name ?? (pythonManifest(root) && readPython(root).name)
    ?? readPhp(root).name ?? path.basename(root);
}

// ---------- discovery

function unquote(s) {
  return s.trim().replace(/^["']|["']$/g, '');
}

function parsePnpmWorkspace(text) {
  const out = [];
  let inPackages = false;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (/^\s*(#|$)/.test(line)) continue;
    const clean = line.replace(/\s+#.*$/, '');
    if (/^packages\s*:/.test(clean)) {
      const inline = /\[(.*)\]/.exec(clean);
      if (inline) out.push(...inline[1].split(',').map(unquote).filter(Boolean));
      inPackages = !inline;
      continue;
    }
    if (!inPackages) continue;
    if (/^\S/.test(clean)) {
      inPackages = false;
      continue;
    }
    const m = /^\s*-\s*(.+?)\s*$/.exec(clean);
    if (m) out.push(unquote(m[1]));
  }
  return out;
}

function workspaceGlobs(root) {
  const globs = [];
  const ws = readPackageJson(root)?.workspaces;
  if (Array.isArray(ws)) globs.push(...ws);
  else if (Array.isArray(ws?.packages)) globs.push(...ws.packages);
  const pnpmFile = path.join(root, 'pnpm-workspace.yaml');
  if (exists(pnpmFile)) globs.push(...parsePnpmWorkspace(readText(pnpmFile)));
  return [...new Set(globs)];
}

function segmentRegex(seg) {
  const body = seg.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]');
  return new RegExp(`^${body}$`);
}

function matchDirs(root, segs, rel = '') {
  if (!segs.length) return [rel];
  const [seg, ...rest] = segs;
  if (seg === '**') {
    const out = matchDirs(root, rest, rel);
    for (const child of listDirs(root, rel)) out.push(...matchDirs(root, segs, joinRel(rel, child)));
    return out;
  }
  if (!/[*?]/.test(seg)) {
    const next = joinRel(rel, seg);
    return isDir(path.join(root, next)) ? matchDirs(root, rest, next) : [];
  }
  const re = segmentRegex(seg);
  return listDirs(root, rel)
    .filter((name) => re.test(name))
    .flatMap((name) => matchDirs(root, rest, joinRel(rel, name)));
}

function expandGlobs(root, globs) {
  const include = new Set();
  const exclude = new Set();
  for (const glob of globs) {
    const negated = glob.startsWith('!');
    const pattern = toPosix(negated ? glob.slice(1) : glob).replace(/^\.\//, '').replace(/\/+$/, '');
    const segs = pattern.split('/').filter(Boolean);
    for (const dir of matchDirs(root, segs)) (negated ? exclude : include).add(dir);
  }
  return [...include].filter((d) => d && !exclude.has(d));
}

function findPythonDirs(root, skip) {
  const out = [];
  const walk = (rel, depth) => {
    for (const name of listDirs(root, rel)) {
      const child = joinRel(rel, name);
      if (skip.has(child)) continue;
      if (pythonManifest(path.join(root, child))) {
        out.push(child);
        continue;
      }
      if (depth < PY_MAX_DEPTH) walk(child, depth + 1);
    }
  };
  walk('', 1);
  return out;
}

function findSkillDirs(root, skip) {
  const out = [];
  const walk = (rel, depth) => {
    for (const name of listDirs(root, rel)) {
      const child = joinRel(rel, name);
      if (skip.has(child)) continue;
      if (exists(path.join(root, child, 'SKILL.md'))) {
        out.push(child);
        continue;
      }
      if (depth < PY_MAX_DEPTH) walk(child, depth + 1);
    }
  };
  walk('', 1);
  return out;
}

function findPhpDirs(root, skip) {
  const out = [];
  const walk = (rel, depth) => {
    for (const name of listDirs(root, rel)) {
      const child = joinRel(rel, name);
      if (skip.has(child)) continue;
      if (exists(path.join(root, child, 'composer.json'))) {
        out.push(child);
        continue;
      }
      if (depth < PY_MAX_DEPTH) walk(child, depth + 1);
    }
  };
  walk('', 1);
  return out;
}

function detectPackageManager(root) {
  const declared = readPackageJson(root)?.packageManager?.split('@')[0];
  if (declared) return declared;
  if (exists(path.join(root, 'pnpm-lock.yaml')) || exists(path.join(root, 'pnpm-workspace.yaml'))) return 'pnpm';
  if (exists(path.join(root, 'yarn.lock'))) return 'yarn';
  if (exists(path.join(root, 'bun.lockb')) || exists(path.join(root, 'bun.lock'))) return 'bun';
  if (exists(path.join(root, 'package.json'))) return 'npm';
  return null;
}

function discover(root) {
  const packages = new Map();
  const nodeDirs = expandGlobs(root, workspaceGlobs(root)).filter((d) => exists(path.join(root, d, 'package.json')));
  for (const d of nodeDirs) packages.set(d, 'node');
  const skillDirs = findSkillDirs(root, new Set(nodeDirs));
  for (const d of skillDirs) packages.set(d, 'skill');
  const pythonDirs = findPythonDirs(root, new Set([...nodeDirs, ...skillDirs]));
  for (const d of pythonDirs) packages.set(d, 'python');
  for (const d of findPhpDirs(root, new Set([...nodeDirs, ...skillDirs, ...pythonDirs]))) packages.set(d, 'php');
  return {
    packages: new Map([...packages].sort(([a], [b]) => a.localeCompare(b))),
    turbo: exists(path.join(root, 'turbo.json')),
    packageManager: detectPackageManager(root),
  };
}

// ---------- manifest

function findRoot(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (exists(path.join(dir, MANIFEST))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function loadManifest(root) {
  const file = path.join(root, MANIFEST);
  if (!exists(file)) throw new CliError(`No ${MANIFEST} in ${root}. Run "init" first.`);
  const data = readJson(file);
  if (!data.stack) throw new CliError(`${MANIFEST} is missing "stack"`);
  parseVersion(data.stack.version, 'stack');
  checkSince(data.stack.since, 'stack');
  checkTag(data.stack.tag, 'stack');
  data.packages ??= {};
  for (const [rel, pkg] of Object.entries(data.packages)) {
    parseVersion(pkg.version, rel);
    checkSince(pkg.since, rel);
    checkTag(pkg.tag, rel);
    if (!TYPES.includes(pkg.type)) {
      throw new CliError(`Invalid type "${pkg.type}" for ${rel} in ${MANIFEST}: expected ${TYPES.join(' or ')}`);
    }
  }
  loadHooks(data);
  loadFeatured(data);
  loadCategories(data);
  return data;
}

const CATEGORY_COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

// Validates the optional "categories" key (an ordered object: name -> { color? }) and each package's
// optional "category" (a string). Returns [{ name, color }] in file order; color is null when unset.
// A package may name a category that is not defined: collectWarnings reports it, it counts as none.
function loadCategories(manifest) {
  const raw = manifest.categories;
  const list = [];
  if (raw != null) {
    if (typeof raw !== 'object' || Array.isArray(raw)) {
      throw new CliError(`Invalid "categories" in ${MANIFEST}: expected an object of category names`);
    }
    for (const [name, value] of Object.entries(raw)) {
      if (!name.trim() || name !== name.trim() || /[\x00-\x1f]/.test(name)) {
        throw new CliError(`Invalid category name "${name}" in ${MANIFEST}: no leading or trailing spaces, no control characters`);
      }
      if (value == null || typeof value !== 'object' || Array.isArray(value)) {
        throw new CliError(`Invalid category "${name}" in ${MANIFEST}: expected an object like { "color": "#4aa3ff" }`);
      }
      if (value.color != null && (typeof value.color !== 'string' || !CATEGORY_COLOR.test(value.color))) {
        throw new CliError(`Invalid color "${value.color}" for category "${name}" in ${MANIFEST}: expected #rgb or #rrggbb`);
      }
      list.push({ name, color: value.color ?? null });
    }
  }
  for (const [rel, pkg] of Object.entries(manifest.packages ?? {})) {
    if (pkg.category != null && (typeof pkg.category !== 'string' || !pkg.category.trim())) {
      throw new CliError(`Invalid category for ${rel} in ${MANIFEST}: expected a category name`);
    }
  }
  return list;
}

const FEATURE_LEVELS = ['regular', 'promoted', 'main'];

// Validates the featured levels: each package's optional "featured" is one of FEATURE_LEVELS (any number
// of packages can be "main"). A legacy top-level "featured" array (an ordered list of paths, from before the
// levels) is migrated in memory: its packages become "promoted" (an explicit level wins) and the key is
// dropped, so the next write stores the levels on the packages. Returns the level of each package.
function loadFeatured(manifest) {
  const raw = manifest.featured;
  if (raw != null) {
    if (!Array.isArray(raw) || raw.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new CliError(`Invalid "featured" in ${MANIFEST}: expected an array of package paths (or remove it and use "featured" levels on the packages)`);
    }
    for (const rel of raw) {
      const pkg = manifest.packages?.[rel];
      if (pkg && pkg.featured == null) pkg.featured = 'promoted';
    }
    delete manifest.featured;
  }
  const levels = new Map();
  for (const [rel, pkg] of Object.entries(manifest.packages ?? {})) {
    if (pkg.featured == null) continue;
    if (!FEATURE_LEVELS.includes(pkg.featured)) {
      throw new CliError(`Invalid featured level "${pkg.featured}" for ${rel} in ${MANIFEST}: expected ${FEATURE_LEVELS.join(', ')}`);
    }
    levels.set(rel, pkg.featured);
  }
  return levels;
}

// Packages as [rel, pkg, level, category]: the main packages first (sorted), then the promoted ones (sorted), then
// one group per category in the "categories" order (a group lists its regular featured packages first, then
// the others, each sorted), then the packages with no (or an undefined) category. `level` is "main",
// "promoted", "regular" or null; `category` is the defined category's name or null. The stack row goes
// between the main packages and the rest (the callers place it).
function orderedPackages(manifest) {
  const known = new Set(loadCategories(manifest).map((x) => x.name));
  const categoryOf = (pkg) => (known.has(pkg.category) ? pkg.category : null);
  const levels = loadFeatured(manifest);
  const all = Object.entries(manifest.packages)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([rel, pkg]) => [rel, pkg, levels.get(rel) ?? null, categoryOf(pkg)]);
  const of = (level) => all.filter((row) => row[2] === level);
  const groups = [...known, null].flatMap((name) => {
    const rows = all.filter((row) => row[2] !== 'main' && row[2] !== 'promoted' && row[3] === name);
    return [...rows.filter((row) => row[2] === 'regular'), ...rows.filter((row) => row[2] !== 'regular')];
  });
  return [...of('main'), ...of('promoted'), ...groups];
}

const STAR = '★';

// One glyph per level, so the levels differ by shape and not only by color: an outlined star for
// regular, a filled star for promoted, a diamond for main.
const LEVEL_GLYPH = { regular: '☆', promoted: STAR, main: '◆' };
const paintLevel = (level) => (level === 'main' ? c.boldYellow : c.yellow);

// TARGET column text. When any package is featured, every row gets a 2 character lead so the
// names stay aligned: the level's glyph for featured packages, blanks for the rest (and the stack).
function targetLead(level, anyFeatured) {
  return level ? `${LEVEL_GLYPH[level]} ` : anyFeatured ? '  ' : '';
}

// The lead as shown (the glyph painted).
const shownLead = (level, anyFeatured) => (level ? `${paintLevel(level)(LEVEL_GLYPH[level])} ` : targetLead(level, anyFeatured));

// Validates the optional "hooks" key and returns { event: [command, ...] }.
function loadHooks(manifest) {
  const hooks = {};
  const raw = manifest.hooks;
  if (raw == null) return hooks;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new CliError(`Invalid "hooks" in ${MANIFEST}: expected an object keyed by ${HOOK_EVENTS.join(' or ')}`);
  }
  for (const [event, value] of Object.entries(raw)) {
    if (!HOOK_EVENTS.includes(event)) {
      throw new CliError(`Unknown hook "${event}" in ${MANIFEST}: expected ${HOOK_EVENTS.join(' or ')}`);
    }
    const list = typeof value === 'string' ? [value] : value;
    if (!Array.isArray(list) || list.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new CliError(`Invalid hooks.${event} in ${MANIFEST}: expected a command string or an array of command strings`);
    }
    hooks[event] = list;
  }
  return hooks;
}

function saveManifest(root, data, dryRun) {
  const packages = Object.fromEntries(Object.entries(data.packages).sort(([a], [b]) => a.localeCompare(b)));
  // "categories" is written right after "stack" and omitted when empty. The featured levels live on the
  // packages; a legacy top-level "featured" array is never written back.
  const out = {};
  for (const [key, value] of Object.entries(data)) {
    if (key === 'featured' || key === 'categories') continue;
    out[key] = key === 'packages' ? packages : value;
    if (key === 'stack') {
      if (data.categories && Object.keys(data.categories).length) out.categories = data.categories;
    }
  }
  const text = `${JSON.stringify(out, null, 2)}\n`;
  if (!dryRun) writeAtomic(path.join(root, MANIFEST), text);
}

function resolveTarget(root, manifest, target) {
  if (target === 'stack') return null;
  const norm = toPosix(target).replace(/^\.\//, '').replace(/\/+$/, '');
  if (manifest.packages[norm]) return norm;
  const keys = Object.keys(manifest.packages);
  const byName = keys.filter((k) => readNative(root, k, manifest.packages[k].type).name === target);
  if (byName.length === 1) return byName[0];
  const byBase = keys.filter((k) => path.posix.basename(k) === norm);
  if (byBase.length === 1 && !byName.length) return byBase[0];
  const candidates = [...new Set([...byName, ...byBase])];
  if (candidates.length > 1) {
    throw new CliError(`"${target}" is ambiguous: ${candidates.join(', ')}. Use the package path.`);
  }
  throw new CliError(`Unknown target "${target}". Run "list" to see targets.`);
}

// ---------- output helpers

// A cell is a string or { text, shown }; widths come from `text` so color codes don't skew alignment.
const cell = (text, paint = String) => ({ text: String(text), shown: paint(String(text)) });
const plainOf = (x) => (typeof x === 'object' ? x.text : String(x));
const shownOf = (x) => (typeof x === 'object' ? x.shown : String(x));

function table(rows, indent = '') {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => plainOf(r[i]).length)));
  return rows
    .map((r) => indent + r
      .map((x, i) => (i === r.length - 1 ? shownOf(x) : shownOf(x) + ' '.repeat(widths[i] - plainOf(x).length)))
      .join('  '))
    .join('\n');
}

const header = (labels) => labels.map((l) => cell(l, c.bold));

function commandCell(prefix, target, part) {
  return {
    text: `${prefix} ${target} ${part}`,
    shown: `${c.dim(prefix)} ${colorTarget(target)} ${(part === 'major' ? c.yellow : c.green)(part)}`,
  };
}

function bumpCommandPrefix(root) {
  const scripts = readPackageJson(root)?.scripts ?? {};
  const pm = detectPackageManager(root);
  const run = (name) => ({ pnpm: `pnpm ${name}`, yarn: `yarn ${name}`, bun: `bun run ${name}` })[pm] ?? `npm run ${name} --`;
  if (/version\.mjs/.test(scripts.ver ?? '')) return `${run('ver')} bump`;
  if (scripts['version:bump']) return run('version:bump');
  const self = fileURLToPath(import.meta.url);
  const rel = toPosix(path.relative(root, self));
  return `node ${rel.startsWith('..') ? self : rel} bump`;
}

function printSyncResults(root, results, dryRun) {
  for (const r of results) {
    const file = toPosix(path.relative(root, r.file)) || r.file;
    if (r.status === 'updated') {
      const verb = dryRun ? c.yellow('would update') : c.green('updated');
      const to = r.hook ? c.dim('(changed by hook)') : `${c.dim('->')} ${c.boldGreen(r.version)}`;
      console.log(`  ${verb} ${file} ${to}`);
    } else if (r.status === 'skipped') console.log(`  ${c.yellow('skipped')} ${file} ${c.dim(`(${r.reason})`)}`);
    else if (r.status === 'missing') console.log(`  ${c.yellow('skipped')} ${file} ${c.dim('(file not found)')}`);
  }
}

function collectWarnings(root, manifest, discovered) {
  const warnings = [];
  for (const [rel, type] of discovered.packages) {
    if (!manifest.packages[rel]) warnings.push(`${rel} (${type}) is on disk but not in ${MANIFEST}. Run "init" to add it.`);
  }
  const knownCategories = new Set(loadCategories(manifest).map((x) => x.name));
  for (const [rel, pkg] of Object.entries(manifest.packages)) {
    if (pkg.category != null && !knownCategories.has(pkg.category)) {
      warnings.push(`${rel} is in category "${pkg.category}", which is not in ${MANIFEST} categories. Run "category ${pkg.category}" to create it or "categorize --none ${rel}" to clear it.`);
    }
    if (!isDir(path.join(root, rel))) {
      warnings.push(`${rel} is in ${MANIFEST} but not on disk. Run "init --prune" to remove it.`);
      continue;
    }
    const native = readNative(root, rel, pkg.type).version;
    const mm = majorMinor(native);
    if (mm && mm !== pkg.version) {
      warnings.push(`${rel}: native version ${native} does not match ${pkg.version}. Run "sync" to fix.`);
    }
  }
  for (const { file, version } of stackNativeVersions(root)) {
    const mm = majorMinor(version);
    if (mm && mm !== manifest.stack.version) {
      warnings.push(`stack: root ${file} has ${version}, which does not match ${manifest.stack.version}. Run "sync" to fix.`);
    }
  }
  return warnings;
}

// ---------- commands

function cmdList(root, flags) {
  const manifest = loadManifest(root);
  const discovered = discover(root);
  const prefix = bumpCommandPrefix(root);
  const cmd = (target, part) => `${prefix} ${target} ${part}`;
  const warnings = collectWarnings(root, manifest, discovered);
  const categories = loadCategories(manifest);
  const colorOf = (name) => categories.find((x) => x.name === name)?.color ?? null;
  const packages = orderedPackages(manifest).map(([rel, pkg, level, category]) => ({
    path: rel,
    name: readNative(root, rel, pkg.type).name,
    type: pkg.type,
    featured: level !== null,
    level,
    category,
    version: pkg.version,
    since: pkg.since ?? null,
    tag: pkg.tag ?? null,
    commands: { minor: cmd(rel, 'minor'), major: cmd(rel, 'major') },
  }));

  if (flags.json) {
    const output = {
      root,
      turbo: discovered.turbo,
      packageManager: discovered.packageManager,
      stack: {
        name: stackName(root),
        version: manifest.stack.version,
        since: manifest.stack.since ?? null,
        tag: manifest.stack.tag ?? null,
        commands: { minor: cmd('stack', 'minor'), major: cmd('stack', 'major') },
      },
      // `main` is the first main package (kept for older readers), `mains` lists them all.
      main: packages.find((p) => p.level === 'main')?.path ?? null,
      mains: packages.filter((p) => p.level === 'main').map((p) => p.path),
      categories,
      packages,
      warnings,
    };
    console.log(JSON.stringify(output, null, 2));
    return;
  }

  const tooling = [discovered.turbo && 'turborepo', discovered.packageManager].filter(Boolean).join(', ');
  console.log(`${c.dim('Repo:')} ${c.bold(root)}${tooling ? ` ${c.dim(`(${tooling})`)}` : ''}\n`);
  const sinceCell = (since) => cell(since ?? '-', c.dim);
  const anyFeatured = packages.some((p) => p.featured);
  // Plain text sets the column width; the glyph is colored in the shown text.
  const targetCell = (target, level, paint) => {
    const lead = targetLead(level, anyFeatured);
    return { text: lead + target, shown: shownLead(level, anyFeatured) + paint(target) };
  };
  // With categories, rows follow the grouped order, the target takes its category's color and a
  // CATEGORY column (last, so it never skews the others) names it.
  const anyCategories = categories.length > 0;
  const withCategory = (row, p) => (anyCategories ? [...row, cell(p?.category ?? '-', p?.category ? hexPaint(colorOf(p.category)) : c.dim)] : row);
  // A TAG column (after CATEGORY, so it never skews the others) shows once any version has a tag.
  const anyTags = manifest.stack.tag != null || packages.some((p) => p.tag != null);
  const withTag = (row, tag) => (anyTags ? [...row, cell(tag ?? '-', tag ? c.boldYellow : c.dim)] : row);
  const packageRow = (p) => withTag(withCategory([
    targetCell(p.path, p.level, p.category && colorOf(p.category) ? hexPaint(colorOf(p.category)) : c.cyan),
    cell(p.type, colorType(p.type)), cell(p.version, c.bold),
    sinceCell(p.since), cell(p.name ?? '-', c.dim),
  ], p), p.tag);
  // The main packages sit on top, above the stack row.
  const rows = [
    header([
      'TARGET', 'TYPE', 'VERSION', 'SINCE', 'NAME',
      ...(anyCategories ? ['CATEGORY'] : []), ...(anyTags ? ['TAG'] : []),
    ]),
    ...packages.filter((p) => p.level === 'main').map(packageRow),
    withTag(withCategory([
      targetCell('stack', null, c.boldMagenta), cell('stack', c.magenta), cell(manifest.stack.version, c.boldMagenta),
      sinceCell(manifest.stack.since), cell(stackName(root), c.dim),
    ], null), manifest.stack.tag),
    ...packages.filter((p) => p.level !== 'main').map(packageRow),
  ];
  console.log(table(rows));
  console.log(`\n${c.bold('Bump commands')} ${c.dim('(package bumps raise the stack minor once per command):')}`);
  const packageCmd = (p) => [commandCell(prefix, p.path, 'minor'), commandCell(prefix, p.path, 'major')];
  const cmdRows = [
    ...packages.filter((p) => p.level === 'main').map(packageCmd),
    [commandCell(prefix, 'stack', 'minor'), commandCell(prefix, 'stack', 'major')],
    ...packages.filter((p) => p.level !== 'main').map(packageCmd),
  ];
  console.log(table(cmdRows, '  '));
  if (warnings.length) {
    console.log(`\n${c.yellow(c.bold('Warnings:'))}`);
    for (const w of warnings) console.log(`  ${c.yellow('-')} ${c.yellow(w)}`);
  }
}

// One command (or one interactive session) raises the stack minor at most once, however
// many packages it bumps. An explicit stack bump in that same command is the only stack
// change. `stackMinorDone` is set once this process has already raised the stack, so later
// package bumps in the interactive list do not raise it again.
function applyBumps(root, bumps, dryRun, { stackMinorDone = false, noHooks = false } = {}) {
  if (!bumps.length) throw new CliError('Usage: bump <target> <major|minor> [<target> <major|minor> ...]');
  for (const { part } of bumps) {
    if (!PARTS.includes(part)) throw new CliError(`Invalid part "${part}": expected major or minor`);
  }
  const manifest = loadManifest(root);
  const resolved = bumps.map(({ target, part }) => ({ rel: resolveTarget(root, manifest, target), part }));
  const changes = [];
  const packageRels = [];
  const assigned = today();
  let explicitStack = false;

  for (const { rel, part } of resolved) {
    if (!rel) {
      explicitStack = true;
      const nextStack = bumpVersion(manifest.stack.version, part, 'stack');
      changes.push(['stack', manifest.stack.version, nextStack, assigned]);
      manifest.stack = stampVersion(manifest.stack, nextStack, assigned);
      continue;
    }
    const pkg = manifest.packages[rel];
    const next = bumpVersion(pkg.version, part, rel);
    changes.push([rel, pkg.version, next, assigned]);
    manifest.packages[rel] = stampVersion(pkg, next, assigned);
    if (!packageRels.includes(rel)) packageRels.push(rel);
  }

  let consumedStackMinor = stackMinorDone;
  if (explicitStack) consumedStackMinor = true;
  else if (packageRels.length && !stackMinorDone) {
    const nextStack = bumpVersion(manifest.stack.version, 'minor', 'stack');
    changes.push(['stack', manifest.stack.version, nextStack, assigned]);
    manifest.stack = stampVersion(manifest.stack, nextStack, assigned);
    consumedStackMinor = true;
  }

  saveManifest(root, manifest, dryRun);
  const results = [];
  for (const rel of packageRels) {
    results.push(syncPackage(root, rel, manifest.packages[rel].type, manifest.packages[rel].version, dryRun, categoryHint(manifest, rel)));
  }
  if (changes.some(([t]) => t === 'stack')) results.push(...syncStack(root, manifest.stack.version, dryRun));
  // A failing hook must not hide that the bump was already written, so it is returned, not thrown.
  let hooks = [];
  let hookError = null;
  try {
    hooks = runPostSync(root, manifest, results, changes, { dryRun, noHooks });
  } catch (e) {
    if (!(e instanceof CliError)) throw e;
    hookError = e;
  }
  return { changes, results, consumedStackMinor, hooks, hookError };
}

// Runs the postSync hooks after manifests were written. Files the hooks changed are appended to
// `results` as updated entries (without a version) so they are reported and committed with the rest.
function runPostSync(root, manifest, results, changes, { dryRun, noHooks }) {
  const files = new Set([MANIFEST]);
  for (const r of results) if (r.status === 'updated') files.add(toPosix(path.relative(root, r.file)));
  const run = runHooks(root, manifest, 'postSync', { files: [...files], changes }, { dryRun, noHooks });
  for (const file of run.files) {
    if (!files.has(file)) results.push({ file: path.join(root, file), status: 'updated', hook: true });
  }
  return run.ran;
}

function parseBumpArgs(positional) {
  if (positional.length < 2 || positional.length % 2 !== 0) {
    throw new CliError('Usage: bump <target> <major|minor> [<target> <major|minor> ...]');
  }
  const bumps = [];
  for (let i = 0; i < positional.length; i += 2) bumps.push({ target: positional[i], part: positional[i + 1] });
  return bumps;
}

function cmdBump(root, positional, flags) {
  const { changes, results, hooks, hookError } = applyBumps(root, parseBumpArgs(positional), flags.dryRun, {
    noHooks: flags.noHooks,
  });

  console.log(flags.dryRun ? c.yellow('Dry run, no files written:') : c.green(`Updated ${MANIFEST}:`));
  const changeRows = changes.map(([t, from, to, since]) => [
    cell(t, () => colorTarget(t)), cell(from, c.dim), cell('->', c.dim), cell(to, c.boldGreen),
    cell(`since ${since}`, c.dim),
  ]);
  console.log(table(changeRows, '  '));
  printSyncResults(root, results, flags.dryRun);
  printHooks(hooks, flags.dryRun);
  if (hookError) throw hookError;
}

// Features packages at a level (--level, default regular) or takes them out of the levels. Only each
// package's "featured" key changes: no version,
// since, stack bump, native sync or hook is involved.
function cmdFeature(root, positional, flags, on) {
  const verb = on ? 'feature' : 'unfeature';
  if (!positional.length) throw new CliError(`Usage: ${verb} ${on ? '[--level regular|promoted|main] ' : ''}<target> [<target> ...]`);
  if (!on && flags.level != null) throw new CliError('--level only goes with "feature"; "unfeature" takes a package out of every level');
  const level = flags.level ?? 'regular';
  if (!FEATURE_LEVELS.includes(level)) {
    throw new CliError(`Invalid level "${level}": expected ${FEATURE_LEVELS.join(', ')}`);
  }
  const manifest = loadManifest(root);
  const rels = [];
  for (const target of positional) {
    const rel = resolveTarget(root, manifest, target);
    if (!rel) throw new CliError(`The stack cannot be ${verb}d: only packages can.`);
    if (!rels.includes(rel)) rels.push(rel);
  }
  const rows = [];
  const name = (l) => (l === 'regular' ? 'featured' : l);
  for (const rel of rels) {
    const pkg = manifest.packages[rel];
    const before = pkg.featured ?? null;
    const next = on ? level : null;
    if (next) pkg.featured = next;
    else delete pkg.featured;
    const outcome = before === next
      ? (next ? `already ${name(next)}` : 'not featured')
      : (next ? (before ? `${name(before)} -> ${name(next)}` : name(next)) : 'unfeatured');
    rows.push([cell(rel, c.cyan), cell(outcome, before === next ? c.dim : c.green)]);
  }
  saveManifest(root, manifest, flags.dryRun);
  console.log(flags.dryRun ? c.yellow('Dry run, no files written:') : c.green(`Updated ${MANIFEST}:`));
  console.log(table(rows, '  '));
}

// Lists the categories, or creates / recolors / removes one. Only the "categories" key (and the
// "category" of packages in a removed category) changes: no version, since, stack bump, sync or hook.
function cmdCategory(root, positional, flags) {
  const manifest = loadManifest(root);
  const existing = loadCategories(manifest);
  if (!positional.length) {
    if (flags.remove || flags.color != null) throw new CliError('Usage: category <name> [--color <#hex|none>] [--remove]');
    if (!existing.length) {
      console.log(c.dim('No categories. Create one with: category <name> --color <#hex>'));
      return;
    }
    const counts = (name) => Object.values(manifest.packages).filter((p) => p.category === name).length;
    const rows = [
      header(['CATEGORY', 'COLOR', 'PACKAGES']),
      ...existing.map((x) => [
        cell(x.name, hexPaint(x.color)), cell(x.color ?? '-', x.color ? hexPaint(x.color) : c.dim), cell(counts(x.name), c.dim),
      ]),
    ];
    console.log(table(rows));
    return;
  }
  if (positional.length > 1) throw new CliError('Usage: category <name> [--color <#hex|none>] [--remove]');
  const name = positional[0];
  if (!name.trim() || name !== name.trim() || /[\x00-\x1f]/.test(name)) {
    throw new CliError(`Invalid category name "${name}": no leading or trailing spaces, no control characters`);
  }
  const categories = { ...(manifest.categories ?? {}) };
  let outcome;
  if (flags.remove) {
    if (flags.color != null) throw new CliError('--remove cannot be combined with --color');
    if (!categories[name]) throw new CliError(`Unknown category "${name}". Run "category" to list them.`);
    delete categories[name];
    let cleared = 0;
    for (const pkg of Object.values(manifest.packages)) {
      if (pkg.category === name) {
        delete pkg.category;
        cleared++;
      }
    }
    outcome = `removed (${cleared} package${cleared === 1 ? '' : 's'} left without a category)`;
  } else {
    let color;
    if (flags.color != null) {
      if (flags.color === 'none') color = null;
      else if (CATEGORY_COLOR.test(flags.color)) color = flags.color.toLowerCase();
      else throw new CliError(`Invalid color "${flags.color}": expected #rgb, #rrggbb or none`);
    }
    const before = categories[name];
    const next = { ...(before ?? {}) };
    if (color === null) delete next.color;
    else if (color !== undefined) next.color = color;
    categories[name] = next;
    outcome = !before ? 'created' : color !== undefined && color !== (before.color ?? null) ? 'updated' : 'unchanged';
  }
  manifest.categories = categories;
  saveManifest(root, manifest, flags.dryRun);
  console.log(flags.dryRun ? c.yellow('Dry run, no files written:') : c.green(`Updated ${MANIFEST}:`));
  console.log(table([[cell(name, hexPaint(categories[name]?.color)), cell(outcome, c.green)]], '  '));
}

// Puts packages in a category, or (--none) takes them out of theirs. Only each package's "category"
// key changes, like "feature" changes only "featured".
function cmdCategorize(root, positional, flags) {
  const none = flags.none;
  const usage = 'Usage: categorize <category> <target> [<target> ...]  |  categorize --none <target> [<target> ...]';
  const [category, ...targets] = none ? [null, ...positional] : positional;
  if (!targets.length || (!none && !category)) throw new CliError(usage);
  const manifest = loadManifest(root);
  const known = loadCategories(manifest).map((x) => x.name);
  if (!none && !known.includes(category)) {
    throw new CliError(`Unknown category "${category}"${known.length ? ` (have: ${known.join(', ')})` : ''}. Create it first: category ${category} --color <#hex>`);
  }
  const rows = [];
  for (const target of targets) {
    const rel = resolveTarget(root, manifest, target);
    if (!rel) throw new CliError('The stack has no category: only packages do.');
    const pkg = manifest.packages[rel];
    const changed = none ? pkg.category != null : pkg.category !== category;
    if (changed) {
      if (none) delete pkg.category;
      else pkg.category = category;
    }
    const outcome = none ? (changed ? 'no category' : 'had no category') : (changed ? `-> ${category}` : `already in ${category}`);
    rows.push([cell(rel, c.cyan), cell(outcome, changed ? c.green : c.dim)]);
  }
  saveManifest(root, manifest, flags.dryRun);
  console.log(flags.dryRun ? c.yellow('Dry run, no files written:') : c.green(`Updated ${MANIFEST}:`));
  console.log(table(rows, '  '));
}

// Sets or clears the tag of one version (the stack or a package). Only that entry's "tag" key changes:
// no version, since, stack bump, native sync or hook is involved. A bump drops the tag again.
function cmdTag(root, positional, flags, on) {
  const verb = on ? 'tag' : 'untag';
  const usage = on ? 'Usage: tag <target> <text>' : 'Usage: untag <target> [<target> ...]';
  if (on ? positional.length !== 2 : !positional.length) throw new CliError(usage);
  const manifest = loadManifest(root);
  const targets = on ? [positional[0]] : positional;
  const text = on ? positional[1] : null;
  if (on) {
    const problem = tagProblem(text);
    if (problem) throw new CliError(`Invalid tag "${text}": ${problem}`);
  }
  const rows = [];
  const seen = new Set();
  for (const target of targets) {
    const rel = resolveTarget(root, manifest, target);
    const key = rel ?? 'stack';
    if (seen.has(key)) continue;
    seen.add(key);
    const entry = rel ? manifest.packages[rel] : manifest.stack;
    const before = entry.tag ?? null;
    if (on) entry.tag = text;
    else delete entry.tag;
    const outcome = on
      ? (before === text ? `already "${text}"` : before ? `"${before}" -> "${text}"` : `"${text}"`)
      : (before ? `removed "${before}"` : 'had no tag');
    rows.push([cell(key, () => colorTarget(key)), cell(entry.version, c.dim), cell(outcome, before === text || (!on && !before) ? c.dim : c.green)]);
  }
  saveManifest(root, manifest, flags.dryRun);
  console.log(flags.dryRun ? c.yellow('Dry run, no files written:') : c.green(`Updated ${MANIFEST}:`));
  console.log(table(rows, '  '));
}

// ---------- git helpers (interactive commit button)

function git(root, args) {
  return execFileSync('git', args, {
    cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  });
}

// Last `n` lines of command output, so a failing hook is visible (git/pre-commit print the
// failing hook last, and the first lines are always the hooks that passed).
function tailLines(text, n = 20) {
  const lines = text.trim().split('\n');
  return (lines.length > n ? [`... (${lines.length - n} earlier lines omitted)`, ...lines.slice(-n)] : lines).join('\n');
}

// Dirty files (modified, staged or untracked) under root, mapped to a content hash. Comparing two
// snapshots tells which files a command touched. Empty outside a git repo.
function dirtySnapshot(root) {
  const snap = new Map();
  let top;
  let out;
  try {
    top = git(root, ['rev-parse', '--show-toplevel']).trim();
    out = git(root, ['status', '--porcelain', '-z', '--untracked-files=all']);
  } catch {
    return snap;
  }
  const real = fs.realpathSync(root);
  const parts = out.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    if (entry[0] === 'R' || entry[0] === 'C') i++; // the next entry is the original path
    const abs = path.join(top, entry.slice(3));
    const rel = toPosix(path.relative(real, abs));
    if (rel.startsWith('..')) continue;
    let hash = 'missing';
    try {
      hash = createHash('sha1').update(fs.readFileSync(abs)).digest('hex');
    } catch { /* deleted or unreadable */ }
    snap.set(rel, hash);
  }
  return snap;
}

const shellQuote = (s) => (process.platform === 'win32' ? `"${s}"` : `'${s.replace(/'/g, `'\\''`)}'`);

// Runs the commands a repo configured for `event`. `ctx` is { files, changes }: the files already
// pending and the version changes. Returns { files, ran }: files the hooks changed (relative to root,
// found by diffing the git working tree around each command) and what ran. Commands run through the
// shell from the repo root with {files} replaced and VER_* set. A failing command throws.
function runHooks(root, manifest, event, ctx, { dryRun = false, noHooks = false } = {}) {
  const commands = noHooks ? [] : loadHooks(manifest)[event] ?? [];
  if (!commands.length) return { files: [], ran: [] };
  if (dryRun) return { files: [], ran: commands.map((command) => ({ command, output: '' })) };
  const known = new Set(ctx.files);
  const changed = new Set();
  const ran = [];
  for (const template of commands) {
    const current = [...known];
    const env = {
      ...process.env,
      VER_ROOT: root,
      VER_EVENT: event,
      VER_STACK: manifest.stack.version,
      VER_CHANGES: JSON.stringify(ctx.changes ?? []),
      VER_FILES: current.join('\n'),
    };
    const command = template.replaceAll('{files}', current.map(shellQuote).join(' '));
    const before = dirtySnapshot(root);
    const r = spawnSync(command, {
      cwd: root, env, shell: true, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
    });
    const output = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
    if (r.error || r.status !== 0) {
      const why = r.error ? r.error.message : `exit ${r.status ?? r.signal}`;
      const hint = event === 'postSync'
        ? `\n${MANIFEST} and the manifests are already updated. Fix the hook, then run "sync" to repeat it.` : '';
      throw new CliError(`${event} hook failed (${why}): ${template}${output ? `\n${tailLines(output)}` : ''}${hint}`);
    }
    for (const [file, hash] of dirtySnapshot(root)) {
      if (before.get(file) === hash) continue;
      changed.add(file);
      known.add(file);
    }
    ran.push({ command: template, output });
  }
  return { files: [...changed], ran };
}

function printHooks(ran, dryRun) {
  for (const { command, output } of ran) {
    console.log(`  ${dryRun ? c.yellow('would run') : c.green('ran')} ${c.dim('hook')} ${command}`);
    if (!dryRun && output) for (const line of output.split('\n')) console.log(`    ${c.dim(line)}`);
  }
}

function isGitRepo(root) {
  try {
    git(root, ['rev-parse', '--is-inside-work-tree']);
    return true;
  } catch {
    return false;
  }
}

// Files git would refuse to add (ignored and untracked). check-ignore exits 0 when ignored.
function isIgnored(root, rel) {
  try {
    git(root, ['check-ignore', '-q', '--', rel]);
    return true;
  } catch {
    return false;
  }
}

// Commits exactly `files` (paths relative to root), leaving other staged or unstaged work alone.
// preCommit hooks run first, and files they change are committed too. If the commit fails because
// the repo's own git hooks (pre-commit: whitespace, black, ruff) modified the files, the files are
// staged again and the commit is retried once.
function commitFiles(root, files, message, { noHooks = false, changes = [] } = {}) {
  const paths = files.filter((f) => !isIgnored(root, f));
  if (!paths.length) throw new CliError('Nothing to commit: every changed file is git-ignored');
  const hooked = runHooks(root, loadManifest(root), 'preCommit', { files: paths, changes }, { noHooks });
  for (const f of hooked.files) if (!paths.includes(f) && !isIgnored(root, f)) paths.push(f);

  const attempt = () => {
    git(root, ['add', '--', ...paths]);
    git(root, ['commit', '-m', message, '--', ...paths]);
  };
  const output = (e) => tailLines(`${e.stdout ?? ''}${e.stderr ?? ''}`);
  const before = dirtySnapshot(root);
  try {
    attempt();
  } catch (first) {
    const after = dirtySnapshot(root);
    const autoFixed = paths.some((p) => after.has(p) && after.get(p) !== before.get(p));
    if (!autoFixed) throw new CliError(`git commit failed:\n${output(first)}`);
    try {
      attempt();
    } catch (second) {
      throw new CliError(`git commit failed again after its hooks modified files:\n${output(second)}`);
    }
  }
  return paths;
}

// Collects what the bumps of a session changed so the commit button can commit it.
// `pending` is { files: Set<relative path>, targets: Map<target, { from, to }> }.
function recordPending(root, pending, { changes, results }) {
  for (const r of results) {
    if (r.status === 'updated') pending.files.add(toPosix(path.relative(root, r.file)));
  }
  pending.files.add(MANIFEST);
  for (const [target, from, to] of changes) {
    const prev = pending.targets.get(target);
    pending.targets.set(target, { from: prev?.from ?? from, to });
  }
}

function pendingMessage(pending) {
  const parts = [...pending.targets].map(([t, { from, to }]) => `${t} ${from} -> ${to}`);
  return `Bump versions: ${parts.join(', ')}`;
}

// ---------- interactive list (mouse clickable MINOR / MAJOR buttons)

// Cuts a string to `max` visible characters, keeping ANSI color sequences intact.
function clipVisible(s, max) {
  let visible = 0;
  let out = '';
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\x1b') {
      const end = s.indexOf('m', i);
      if (end !== -1) {
        out += s.slice(i, end + 1);
        i = end;
        continue;
      }
    }
    if (visible >= max) return `${out}\x1b[0m`;
    out += s[i];
    visible++;
  }
  return out;
}

// Builds the screen as lines plus the clickable button regions (1-based screen coordinates).
// `commit` is { available, pending } where pending.files is non-empty once something was bumped.
function buildInteractiveView(root, flags, status, columns, hover, stackMinorDone, commit) {
  const manifest = loadManifest(root);
  const discovered = discover(root);
  const warnings = collectWarnings(root, manifest, discovered);
  const tooling = [discovered.turbo && 'turborepo', discovered.packageManager].filter(Boolean).join(', ');

  const ordered = orderedPackages(manifest);
  const anyFeatured = ordered.some(([, , level]) => level);
  const packageRows = ordered.map(([rel, pkg, level, category]) => ({
    target: rel, level, category, type: pkg.type, version: pkg.version, since: pkg.since ?? '-',
    name: readNative(root, rel, pkg.type).name ?? '-',
  }));
  // The main packages sit on top, above the stack row.
  const rows = [
    ...packageRows.filter((r) => r.level === 'main'),
    { target: 'stack', level: null, type: 'stack', version: manifest.stack.version, since: manifest.stack.since ?? '-', name: stackName(root) },
    ...packageRows.filter((r) => r.level !== 'main'),
  ];
  for (const r of rows) r.lead = targetLead(r.level, anyFeatured);
  const wTarget = Math.max('TARGET'.length, ...rows.map((r) => r.lead.length + r.target.length));
  const wType = Math.max('TYPE'.length, ...rows.map((r) => r.type.length));
  const wVersion = Math.max('VERSION'.length, ...rows.map((r) => r.version.length));
  const wSince = Math.max('SINCE'.length, ...rows.map((r) => r.since.length));
  const pad = (s, w) => s + ' '.repeat(Math.max(0, w - s.length));
  const center = (s, w) => pad(' '.repeat(Math.floor((w - s.length) / 2)) + s, w);
  // A version cell reads "[+] 0.10 [+]": the left [+] bumps major, the right [+] bumps minor.
  // The [+] is painted (inverse when hovered); the spacing around it stays plain.
  const plus = (r, part, base) => {
    const hot = hover?.target === r.target && hover?.part === part;
    return hot ? '\x1b[1;7m[+]\x1b[0m' : base('[+]');
  };
  const xCell = wTarget + 2 + wType + 2; // 0-based column where the version cell starts
  const xMajor = xCell; // "[+]" is 3 wide
  const xMinor = xCell + 3 + 1 + wVersion + 1;
  // version cell "[+] <version> [+]" is wVersion + 8 wide, then SINCE, then NAME
  const wName = Math.max(0, columns - (xCell + wVersion + 8 + 2 + wSince + 2));

  const lines = [];
  const buttons = [];
  lines.push(`${c.dim('Repo:')} ${c.bold(root)}${tooling ? ` ${c.dim(`(${tooling})`)}` : ''}${flags.dryRun ? c.yellow('  dry run') : ''}`);
  lines.push(c.dim('Click [+] before the version for major, after it for minor. Package bumps raise the stack minor once.'));
  lines.push('');
  lines.push([
    c.bold(pad('TARGET', wTarget)), c.bold(pad('TYPE', wType)),
    c.bold(`${' '.repeat(4)}${pad('VERSION', wVersion)}${' '.repeat(4)}`),
    c.bold(pad('SINCE', wSince)), c.bold('NAME'),
  ].join('  '));
  // With categories, a header line starts each group: the promoted block, each category, then the rest.
  // A package's target takes its category's color. The header lines shift the rows below them, and
  // the button hit-boxes use the row's real line index, so they stay right.
  const categories = loadCategories(manifest);
  const colorOf = (name) => categories.find((x) => x.name === name)?.color ?? null;
  let group;
  for (const r of rows) {
    if (categories.length && r.target !== 'stack' && r.level !== 'main') {
      const promoted = r.level === 'promoted';
      const key = promoted ? '\0promoted' : r.category ?? '\0other';
      if (key !== group) {
        group = key;
        const paint = hexPaint(promoted ? null : colorOf(r.category));
        const label = promoted ? `${STAR} promoted` : r.category ?? 'other';
        lines.push(promoted || !r.category ? c.dim(`-- ${label}`) : paint(c.bold(`-- ${label}`)));
      }
    }
    const screenRow = lines.length + 1;
    const typePaint = colorType(r.type);
    const name = wName >= 4 && r.name.length > wName ? `${r.name.slice(0, wName - 1)}…` : r.name;
    const targetPaint = r.target === 'stack' ? c.boldMagenta : r.category && colorOf(r.category) ? hexPaint(colorOf(r.category)) : c.cyan;
    lines.push([
      shownLead(r.level, anyFeatured)
        + targetPaint(pad(r.target, wTarget - r.lead.length)),
      typePaint(pad(r.type, wType)),
      `${plus(r, 'major', c.yellow)} ${c.bold(center(r.version, wVersion))} ${plus(r, 'minor', c.green)}`,
      c.dim(pad(r.since, wSince)),
      c.dim(name),
    ].join('  '));
    buttons.push({ row: screenRow, x1: xMajor + 1, x2: xMajor + 3, target: r.target, part: 'major' });
    buttons.push({ row: screenRow, x1: xMinor + 1, x2: xMinor + 3, target: r.target, part: 'minor' });
  }
  // Hovering a [+] previews what a click would do.
  const stackVersion = manifest.stack.version;
  const hovered = hover && rows.find((r) => r.target === hover.target);
  const canCommit = commit.available && !flags.dryRun && commit.pending.files.size > 0;
  const preview = () => {
    if (hover?.target === COMMIT_BUTTON && canCommit) {
      const n = commit.pending.files.size;
      return `${c.dim('commit:')} ${c.dim(`${n} file${n === 1 ? '' : 's'},`)} ${pendingMessage(commit.pending)}`;
    }
    if (!hovered) return '';
    const next = bumpVersion(hovered.version, hover.part, 'list');
    const self = `${c.dim(`${hover.part}:`)} ${colorTarget(hovered.target)} ${c.dim(hovered.version)} ${c.dim('->')} ${c.bold(next)}`;
    if (hovered.target === 'stack' || stackMinorDone) return self;
    const nextStack = bumpVersion(stackVersion, 'minor', 'stack');
    return `${self}${c.dim(',')} ${c.boldMagenta('stack')} ${c.dim(stackVersion)} ${c.dim('->')} ${c.bold(nextStack)}`;
  };
  lines.push('');
  lines.push(preview());
  lines.push('');
  // The commit button line is always present (blank until there is something to commit) so
  // the rows below it never shift when it appears.
  if (canCommit) {
    const label = '[ Commit changed files ]';
    const hot = hover?.target === COMMIT_BUTTON;
    lines.push(hot ? `\x1b[1;7m${label}\x1b[0m` : c.boldCyan(label));
    buttons.push({ row: lines.length, x1: 1, x2: label.length, target: COMMIT_BUTTON, part: COMMIT_BUTTON });
  } else lines.push('');
  lines.push(status || '');
  // The exit line is clickable too: any key or a click on it quits.
  const exitLabel = 'Press any key to exit';
  lines.push(hover?.target === EXIT_BUTTON ? `\x1b[1;7m${exitLabel}\x1b[0m` : c.bold(exitLabel));
  buttons.push({ row: lines.length, x1: 1, x2: exitLabel.length, target: EXIT_BUTTON, part: EXIT_BUTTON });
  if (warnings.length) {
    lines.push('');
    lines.push(c.yellow(c.bold('Warnings:')));
    for (const w of warnings) lines.push(`  ${c.yellow('-')} ${c.yellow(w)}`);
  }
  return { lines, buttons };
}

function cmdInteractive(root, flags) {
  const out = process.stdout;
  const inp = process.stdin;
  const log = [];
  let status = '';
  let buttons = [];
  let hover = null; // { target, part } of the button under the pointer
  let stackMinorDone = false;
  // Files and version changes from bumps not yet committed (see the commit button).
  const commit = { available: !flags.dryRun && isGitRepo(root), pending: { files: new Set(), targets: new Map() } };

  const render = () => {
    let lines;
    try {
      ({ lines, buttons } = buildInteractiveView(root, flags, status, out.columns || 100, hover, stackMinorDone, commit));
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      lines = [`${c.red(c.bold('error:'))} ${e.message}`];
      buttons = [];
    }
    // Every line must fit on one screen row: a wrapped line shifts the rows below it, and the
    // button hit-boxes (computed from line index) would then sit one row off from what is drawn.
    const cols = Math.max(10, (out.columns || 100) - 1);
    const rows = out.rows || lines.length;
    const fitted = lines.slice(0, rows).map((l) => clipVisible(l, cols));
    // Overwrite in place (clear each line's tail, then the rest) so hover redraws don't flicker.
    out.write(`\x1b[H${fitted.map((l) => `${l}\x1b[K`).join('\r\n')}\x1b[J`);
  };

  const buttonAt = (x, y) => buttons.find((b) => b.row === y && x >= b.x1 && x <= b.x2);

  const setHover = (x, y) => {
    const hit = buttonAt(x, y);
    const next = hit ? { target: hit.target, part: hit.part } : null;
    if (next?.target === hover?.target && next?.part === hover?.part) return;
    hover = next;
    render();
  };

  let done = false;
  const quit = (code = 0) => {
    if (done) return;
    done = true;
    out.write('\x1b[?1006l\x1b[?1003l\x1b[?25h\x1b[?1049l');
    inp.setRawMode(false);
    inp.pause();
    for (const line of log) console.log(line);
    if (commit.available && commit.pending.files.size) console.log(`not committed: ${[...commit.pending.files].join(', ')}`);
    process.exit(code);
  };

  const commitPending = () => {
    const { files, targets } = commit.pending;
    if (!files.size) return;
    const message = pendingMessage(commit.pending);
    const changes = [...targets].map(([t, { from, to }]) => [t, from, to]);
    const committed = commitFiles(root, [...files], message, { noHooks: flags.noHooks, changes });
    files.clear();
    targets.clear();
    hover = null;
    log.push(`committed ${committed.length} file${committed.length === 1 ? '' : 's'}: ${message}`);
    status = `${c.green('committed')} ${c.dim(`${committed.length} file${committed.length === 1 ? '' : 's'}: ${message}`)}`;
  };

  const click = (x, y) => {
    const hit = buttonAt(x, y);
    if (!hit) return;
    if (hit.target === EXIT_BUTTON) return quit();
    try {
      if (hit.target === COMMIT_BUTTON) {
        commitPending();
        render();
        return;
      }
      const applied = applyBumps(root, [{ target: hit.target, part: hit.part }], flags.dryRun, {
        stackMinorDone, noHooks: flags.noHooks,
      });
      const { changes } = applied;
      stackMinorDone = applied.consumedStackMinor;
      if (!flags.dryRun) recordPending(root, commit.pending, applied);
      const text = changes.map(([t, from, to]) => `${t} ${from} -> ${to}`).join(', ');
      const prefix = flags.dryRun ? 'would bump' : 'bumped';
      log.push(`${prefix} ${hit.target} ${hit.part}: ${text}`);
      status = `${c.green(prefix)} ${colorTarget(hit.target)} ${hit.part}: ${c.dim(text)}`;
      if (applied.hookError) throw applied.hookError;
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      // The screen is one row per line, so show the first line and print the full text on exit.
      const [first, ...more] = e.message.split('\n');
      status = `${c.red('error:')} ${first}${more.length ? c.dim(' (details printed on exit)') : ''}`;
      if (more.length) log.push(`${cErr.red('error:')} ${e.message}`);
    }
    render();
  };

  // alt screen, hide cursor, SGR mouse reporting incl. motion (1003) so we can highlight on hover
  out.write('\x1b[?1049h\x1b[?25l\x1b[?1003h\x1b[?1006h');
  inp.setRawMode(true);
  inp.setEncoding('utf8');
  inp.resume();
  inp.on('data', (s) => {
    // SGR mouse event: ESC [ < button ; x ; y (M press/motion | m release).
    // Button 0 is a left click; bit 32 marks pointer motion (35 = moved with no button held).
    const mouse = /\x1b\[<(\d+);(\d+);(\d+)([Mm])/g;
    // Anything that is not a mouse event is a keypress, and any key exits.
    if (s.replace(mouse, '') !== '') return quit();
    for (const m of s.matchAll(mouse)) {
      const b = Number(m[1]);
      const x = Number(m[2]);
      const y = Number(m[3]);
      if (b & 32) setHover(x, y);
      else if (b === 0 && m[4] === 'M') click(x, y);
    }
  });
  out.on('resize', render);
  process.on('SIGTERM', () => quit(143));
  process.on('exit', () => {
    if (!done) out.write('\x1b[?1006l\x1b[?1003l\x1b[?25h\x1b[?1049l');
  });
  render();
}

function cmdInit(root, flags) {
  const discovered = discover(root);
  const file = path.join(root, MANIFEST);
  const existing = exists(file);
  const manifest = existing ? loadManifest(root) : { stack: { version: null }, packages: {} };
  const added = [];
  const removed = [];
  const assigned = today();

  if (!existing) {
    const seed = stackNativeVersions(root).map((n) => majorMinor(n.version)).find(Boolean);
    manifest.stack = stampVersion(manifest.stack, seed ?? '0.1', assigned);
  }
  for (const [rel, type] of discovered.packages) {
    if (manifest.packages[rel]) continue;
    const version = majorMinor(readNative(root, rel, type).version) ?? '0.1';
    manifest.packages[rel] = stampVersion({ type }, version, assigned);
    added.push([rel, type, version, assigned]);
  }
  if (flags.prune) {
    for (const rel of Object.keys(manifest.packages)) {
      if (!isDir(path.join(root, rel))) {
        removed.push(rel);
        delete manifest.packages[rel];
      }
    }
  }

  saveManifest(root, manifest, flags.dryRun);
  const verb = existing ? (flags.dryRun ? 'Would update' : 'Updated') : flags.dryRun ? 'Would create' : 'Created';
  const stackNote = existing ? '' : ` ${c.dim('(stack')} ${c.boldMagenta(manifest.stack.version)} ${c.dim(`since ${manifest.stack.since})`)}`;
  console.log(`${(flags.dryRun ? c.yellow : c.green)(`${verb} ${MANIFEST}`)}${stackNote}`);
  if (added.length) {
    const addedRows = added.map(([rel, type, version, since]) => [
      cell(rel, c.cyan), cell(type, colorType(type)), cell(version, c.bold), cell(since, c.dim),
    ]);
    console.log(table([header(['ADDED', 'TYPE', 'VERSION', 'SINCE']), ...addedRows], '  '));
  } else console.log(`  ${c.dim('no new packages found')}`);
  for (const rel of removed) console.log(`  ${c.red('removed')} ${rel}`);
}

function cmdSync(root, flags) {
  const manifest = loadManifest(root);
  const results = [...syncStack(root, manifest.stack.version, flags.dryRun)];
  for (const [rel, pkg] of Object.entries(manifest.packages)) {
    if (isDir(path.join(root, rel))) results.push(syncPackage(root, rel, pkg.type, pkg.version, flags.dryRun, categoryHint(manifest, rel)));
  }
  // postSync hooks run even when nothing changed: they may repair files the CLI does not know about.
  const hooks = runPostSync(root, manifest, results, [], { dryRun: flags.dryRun, noHooks: flags.noHooks });
  const changed = results.filter((r) => r.status !== 'unchanged');
  if (!changed.length) console.log(c.green(`All native manifests already match ${MANIFEST}`));
  else printSyncResults(root, changed, flags.dryRun);
  printHooks(hooks, flags.dryRun);
}

// ---------- main

function parseArgs(argv) {
  const flags = {
    json: false, dryRun: false, prune: false, noHooks: false, help: false, cliVersion: false, root: null,
    color: null, remove: false, none: false, level: null,
  };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') flags.json = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--prune') flags.prune = true;
    else if (a === '--no-hooks') flags.noHooks = true;
    else if (a === '--remove') flags.remove = true;
    else if (a === '--none') flags.none = true;
    else if (a === '--color') {
      flags.color = argv[++i];
      if (!flags.color) throw new CliError('--color needs a value: #rgb, #rrggbb or none');
    } else if (a.startsWith('--color=')) flags.color = a.slice('--color='.length);
    else if (a === '--level') {
      flags.level = argv[++i];
      if (!flags.level) throw new CliError('--level needs a value: regular, promoted or main');
    } else if (a.startsWith('--level=')) flags.level = a.slice('--level='.length);
    else if (a === '--cli-version') flags.cliVersion = true;
    else if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '--root') {
      flags.root = argv[++i];
      if (!flags.root) throw new CliError('--root needs a directory');
    } else if (a.startsWith('--root=')) flags.root = a.slice('--root='.length);
    else if (a === '--') continue;
    else if (a.startsWith('-')) throw new CliError(`Unknown option ${a}`);
    else positional.push(a);
  }
  return { flags, positional };
}

function main() {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const [explicit, ...rest] = positional;
  const command = explicit ?? 'list';
  if (flags.cliVersion) {
    console.log(CLI_VERSION);
    return;
  }
  if (flags.help || command === 'help') {
    console.log(HELP);
    return;
  }
  if (command === 'init') {
    cmdInit(path.resolve(flags.root ?? process.cwd()), flags);
    return;
  }
  const root = flags.root ? path.resolve(flags.root) : findRoot(process.cwd());
  if (!root) throw new CliError(`No ${MANIFEST} found in this directory or any parent. Run "init" from the repo root.`);
  const interactive = explicit === undefined && !flags.json && process.stdin.isTTY && process.stdout.isTTY
    && process.env.TERM !== 'dumb';
  if (interactive) cmdInteractive(root, flags);
  else if (command === 'list') cmdList(root, flags);
  else if (command === 'bump') cmdBump(root, rest, flags);
  else if (command === 'feature' || command === 'unfeature') cmdFeature(root, rest, flags, command === 'feature');
  else if (command === 'category') cmdCategory(root, rest, flags);
  else if (command === 'categorize') cmdCategorize(root, rest, flags);
  else if (command === 'tag' || command === 'untag') cmdTag(root, rest, flags, command === 'tag');
  else if (command === 'sync') cmdSync(root, flags);
  else throw new CliError(`Unknown command "${command}"\n\n${HELP}`);
}

try {
  main();
} catch (e) {
  if (!(e instanceof CliError)) throw e;
  console.error(`${cErr.red(cErr.bold('error:'))} ${e.message}`);
  process.exit(1);
}
