import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { REGISTRY_URL } from '@pulpfixer/kit/constants';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { reporter } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { compareVersions } from '@pulpfixer/kit/util';
import { parseSkillFile, shortDescription } from './discover.js';
import {
  TARGET_IDS,
  inspectPath,
  installPackaged,
  installRemote,
  isPackagedSkillPackage,
  installedSkills,
  parseTargets,
  searchRemote,
  targetDir,
  targetLabel,
  viewRemote,
  type InstalledSkill,
  type RemoteSkill,
  type TargetId,
} from './registry.js';
import { RETIRED_SKILL_PACKAGES, packagedSkill, packagedSkills, type PackagedSkill } from './packages.js';

const AUTH_HINT = 'Check NPM_TOKEN and the auth line in ~/.npmrc (pf setup fixes the latter)';

/** `1.4.0` -> `1.4`, the way the skills repo writes versions. */
const short = (v: string): string => v.replace(/^(\d+\.\d+)\.0$/, '$1');

/** Where installs go: `--to`, else pf's own folder. */
export function defaultTargets(flag?: string): TargetId[] | null {
  return flag ? parseTargets(flag) : ['pf'];
}

export function targetsHelp(): string {
  return TARGET_IDS.map((id) => `${id} (${targetLabel(id)})`).join(', ');
}

/** `pf skill available`: what the registry has, and what is installed here. */
export function listAvailable(home = os.homedir()): number {
  const c = out();
  const shipped = packagedSkills();
  const found = searchRemote();
  if (!found.skills) {
    process.stderr.write(`${badgeLabel('error', err())} could not search ${REGISTRY_URL}: ${found.error}\n${AUTH_HINT}\n`);
    if (!shipped.length) return 1;
  }
  // The registry's ver and pnpm skills were replaced by the ones that ship with pf.
  const remote = (found.skills ?? []).filter((s) => !packagedSkill(s.name));
  const rows: RemoteSkill[] = [...shipped.map((s) => ({ name: s.name, package: s.package, version: s.version, description: skillDescription(s) })), ...remote].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  if (!rows.length) {
    process.stdout.write(`No @pf-skills packages on ${REGISTRY_URL}.\n`);
    return 0;
  }
  const installed = installedSkills(home);
  const width = Math.max(0, ...rows.map((s) => s.name.length));
  for (const s of rows) {
    const mine = installed.filter((i) => i.name === s.name);
    const bundled = shipped.some((p) => p.name === s.name) ? c.dim('ships with pf  ') : '';
    const state = !mine.length
      ? `${bundled}${c.dim('not installed')}`
      : mine.some((i) => compareVersions(s.version, i.version) > 0)
        ? c.yellow(`update: ${mine.map((i) => `${i.target} v${short(i.version)}`).join(', ')}`)
        : `${bundled}${c.green(`installed: ${mine.map((i) => i.target).join(', ')}`)}`;
    process.stdout.write(`  ${c.bold(s.name.padEnd(width))}  v${short(s.version).padEnd(5)}  ${c.dim(shortDescription(s.description, 60))}  ${state}\n`);
  }
  process.stdout.write(`\n${c.dim('install:')} ${termLine('pf skill install <name>', c)}\n`);
  return 0;
}

/** `pf skill install <name...>`: latest version into each target folder. */
export function installSkills(names: string[], targets: TargetId[], opts: { dryRun?: boolean; force?: boolean; home?: string } = {}): number {
  const c = out();
  const r = reporter(c);
  let fails = 0;
  for (const name of names) {
    r.step(name);
    // A skill that ships with pf (version, pnpm, pf-repo, deploy-setup; `ver` is `version`) is copied from pf, not fetched.
    const shipped = packagedSkill(name);
    if (shipped) {
      fails += placePackaged(shipped, targets, opts);
      continue;
    }
    const found = viewRemote(name);
    if (!found.skill) {
      r.fail(found.error!);
      if (!/^no /.test(found.error!)) r.info(AUTH_HINT);
      fails++;
      continue;
    }
    fails += place(found.skill, targets, opts);
  }
  return fails ? 1 : 0;
}

const skillDescription = (s: PackagedSkill): string => {
  try {
    return parseSkillFile(fs.readFileSync(path.join(s.dir, 'SKILL.md'), 'utf8'), s.name).description;
  } catch {
    return '';
  }
};

function placePackaged(skill: PackagedSkill, targets: TargetId[], opts: { dryRun?: boolean; force?: boolean; home?: string }): number {
  return place({ name: skill.name, package: skill.package, version: skill.version, description: '' }, targets, opts, (dest) => {
    try {
      installPackaged(skill, dest, opts.force);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  });
}

type Installer = (dest: string) => { ok: true } | { ok: false; error: string };

function place(skill: RemoteSkill, targets: TargetId[], opts: { dryRun?: boolean; force?: boolean; home?: string }, install?: Installer): number {
  const r = reporter(out());
  let fails = 0;
  for (const target of targets) {
    const dest = path.join(targetDir(target, opts.home), skill.name);
    const current = inspectPath(dest);
    const label = `${skill.package}@${short(skill.version)} -> ${dest}`;
    if ((current.kind === 'link' || current.kind === 'other') && !opts.force) {
      r.warn(`${dest} is ${current.kind === 'link' ? 'a symlink (a skills checkout?)' : 'not a registry install'}: left alone (--force replaces it)`);
      continue;
    }
    if (current.kind === 'registry' && current.package === skill.package && compareVersions(skill.version, current.version!) === 0) {
      r.ok(`${target}: v${short(skill.version)} is installed`);
      continue;
    }
    if (opts.dryRun) {
      r.info(`would install ${label}`);
      continue;
    }
    const done = install ? install(dest) : installRemote(skill, dest, opts.force);
    if (done.ok) r.ok(`${target}: installed v${short(skill.version)}${current.version ? ` (was v${short(current.version)})` : ''}`);
    else {
      r.fail(`${target}: ${done.error}`);
      fails++;
    }
  }
  return fails;
}

/**
 * The ver and pnpm skills used to be registry installs of `@pf-skills/ver` and `@pf-skills/pnpm` in pf's own
 * folder. pf now ships both (the `version` and `pnpm` skills), and a copy in `~/.pf/skills` would shadow the
 * shipped one, so a registry install is removed. So is a symlink there (a skills checkout: only the link is
 * unlinked, never what it points to), and the `<name>.rev<N>.bak` backups the old ver skill left next to them
 * (only folders that carry a retired package's `package.json`). A hand-made folder is never touched; it is
 * reported. `check` and `dryRun` only report.
 */
export function retireStackSkills(opts: { check?: boolean; dryRun?: boolean; home?: string } = {}): number {
  const r = reporter(out());
  const root = targetDir('pf', opts.home);
  const only = !!(opts.check || opts.dryRun);
  const drop = (dir: string, why: string, link = false): void => {
    if (only) {
      r.info(`would remove ${dir}: ${why}`);
      return;
    }
    // A link is unlinked, so a skills checkout behind it is never followed or deleted.
    if (link) fs.unlinkSync(dir);
    else fs.rmSync(dir, { recursive: true, force: true });
    r.ok(`removed ${dir}: ${why}`);
  };
  for (const name of ['ver', 'pnpm']) {
    const dir = path.join(root, name);
    const shipped = `pf ships its own ${name === 'ver' ? 'version' : name} skill now`;
    const mine = inspectPath(dir);
    if (mine.kind === 'registry' && RETIRED_SKILL_PACKAGES.includes(mine.package ?? '')) drop(dir, shipped);
    else if (mine.kind === 'link') drop(dir, `a symlink pf no longer uses (${shipped}); the folder it points to is untouched`, true);
    else if (mine.kind === 'other' && name === 'pnpm') {
      r.info(`${dir} is a folder pf no longer uses, and it wins over the pnpm skill that ships with pf: left alone`);
    }
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(root);
    } catch {
      // no folder, nothing to clean
    }
    for (const entry of entries.filter((e) => new RegExp(`^${name}\\.rev\\d+\\.bak$`).test(e)).sort()) {
      const backup = path.join(root, entry);
      const info = inspectPath(backup);
      // inspectPath calls a folder with a retired package.json `other` (its name is not a skill package), so read it.
      let pkg: string | undefined;
      try {
        pkg = (JSON.parse(fs.readFileSync(path.join(backup, 'package.json'), 'utf8')) as { name?: string }).name;
      } catch {
        // no package.json: not ours
      }
      if (info.kind !== 'link' && info.kind !== 'missing' && RETIRED_SKILL_PACKAGES.includes(pkg ?? '')) drop(backup, `an old backup of the registry ${name} skill`);
    }
  }
  return 0;
}

/**
 * `pf skill update [name...]` and the skills step of `pf update`: bring every registry install
 * (or the named ones) to the latest version. `check` only reports.
 */
export function updateSkills(
  names: string[],
  opts: { check?: boolean; dryRun?: boolean; home?: string } = {},
): number {
  const c = out();
  const r = reporter(c);
  const all = installedSkills(opts.home);
  const chosen = names.length ? all.filter((s) => names.includes(s.name)) : all;
  const unknown = names.filter((n) => !all.some((s) => s.name === n));
  for (const n of unknown) r.warn(`${n} is not installed from the registry (pf skill install ${n})`);
  if (!chosen.length) {
    if (!names.length) r.info(`no skills installed from the registry (see ${'pf skill available'})`);
    return unknown.length ? 1 : 0;
  }
  const latest = new Map<string, RemoteSkill | string>();
  let fails = 0;
  for (const s of chosen) {
    // A copy of a skill that ships with pf follows the version of the package inside this pf.
    if (isPackagedSkillPackage(s.package)) {
      const shipped = packagedSkill(s.name);
      if (!shipped) {
        r.info(`${s.name} (${s.target}) is not a skill this pf ships: left alone`);
        continue;
      }
      if (compareVersions(shipped.version, s.version) <= 0) {
        r.ok(`${s.name} (${s.target}) v${short(s.version)} is the latest`);
      } else if (opts.check) {
        r.warn(`${s.name} (${s.target}) v${short(shipped.version)} is available (you have v${short(s.version)})`);
      } else {
        fails += placePackaged(shipped, [s.target], { dryRun: opts.dryRun, home: opts.home });
      }
      continue;
    }
    if (!latest.has(s.package)) {
      const found = viewRemote(s.package);
      latest.set(s.package, found.skill ?? found.error!);
    }
    const remote = latest.get(s.package)!;
    if (typeof remote === 'string') {
      r.fail(`${s.name} (${s.target}): ${remote}`);
      fails++;
      continue;
    }
    if (compareVersions(remote.version, s.version) <= 0) {
      r.ok(`${s.name} (${s.target}) v${short(s.version)} is the latest`);
      continue;
    }
    if (opts.check) {
      r.warn(`${s.name} (${s.target}) v${short(remote.version)} is available (you have v${short(s.version)})`);
      continue;
    }
    fails += place(remote, [s.target], { dryRun: opts.dryRun, home: opts.home });
  }
  if (fails) r.info(AUTH_HINT);
  return fails || unknown.length ? 1 : 0;
}

/** `pf skill remove <name...>`: delete registry installs only, never a symlink or a hand-made folder. */
export function removeSkills(names: string[], targets: TargetId[] | null, opts: { dryRun?: boolean; home?: string } = {}): number {
  const r = reporter(out());
  let fails = 0;
  const all: InstalledSkill[] = installedSkills(opts.home);
  for (const name of names) {
    const hits = all.filter((s) => s.name === name && (!targets || targets.includes(s.target)));
    if (!hits.length) {
      r.warn(`${name}: no registry install${targets ? ` in ${targets.join(', ')}` : ''}`);
      fails++;
      continue;
    }
    for (const s of hits) {
      if (opts.dryRun) r.info(`would remove ${s.dir}`);
      else {
        fs.rmSync(s.dir, { recursive: true, force: true });
        r.ok(`removed ${s.dir}`);
      }
    }
  }
  return fails ? 1 : 0;
}
