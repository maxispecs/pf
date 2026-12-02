import fs from 'node:fs';
import path from 'node:path';
import type { Context } from '@pulpfixer/kit/context';
import { PACKAGE_NAME, REGISTRY_URL } from '@pulpfixer/kit/constants';
import { writeHomeFile } from '@pulpfixer/kit/config';
import { runCmd } from '@pulpfixer/kit/exec';
import { out } from '@pulpfixer/kit/ui/palette';
import { confirm, reporter } from '@pulpfixer/kit/ui/prompt';
import { compareVersions, readJson, readText, takeFlag } from '@pulpfixer/kit/util';
import { displayVersion } from '@pulpfixer/kit/version';
import { cachedCheckedAt, cachedLatest, fetchLatest, updateStatus, type UpdateStatus } from '../update/check.js';
import { updateSuiteFeatures } from '@pulpfixer/plugin-system';
import { updatePlugins } from '../plugins/manage.js';
import { retireStackSkills, updateSkills } from '../skills/manage.js';
import { TASKS_HELPER_PATHS, findVerCopies, isTasksHelper, resolveTasksHelper } from './repo.js';
import { cliRevision, findVersionsRoot, resolveVerCli } from './ver.js';
import type { Command } from '@pulpfixer/kit/types';

/** Where the repo keeps its copy of the /ver CLI, if it has one. */
export function repoVerCli(root: string): string | null {
  const pkg = readJson<{ scripts?: Record<string, string> }>(root, 'package.json');
  const candidates: string[] = [];
  for (const key of ['ver', 'versions', 'version:list']) {
    const m = /(?:^|\s)((?:\.\/)?[\w./-]*\.mjs)/.exec(pkg?.scripts?.[key] ?? '');
    if (m) candidates.push(m[1]!);
  }
  candidates.push('scripts/version.mjs', 'tools/version.mjs', 'scripts/ver.mjs');
  for (const rel of candidates) {
    const text = readText(root, rel);
    if (text && text.includes('versions.json') && /major\.minor/.test(text)) return path.join(root, rel);
  }
  return null;
}

/** Repo-relative paths of the repo's copies of the /ver CLI (the script-based detection also finds copies that predate CLI_VERSION). */
function verCopies(root: string): string[] {
  const found = new Set<string>(findVerCopies(root, readJson<{ scripts?: Record<string, string> }>(root, 'package.json')?.scripts?.ver));
  const detected = repoVerCli(root);
  if (detected) found.add(path.normalize(path.relative(root, detected)));
  return [...found];
}

/** Repo-relative paths of the repo's copies of the /pnpm helper. */
function tasksCopies(root: string): string[] {
  return TASKS_HELPER_PATHS.filter((rel) => isTasksHelper(readText(root, rel)));
}

/** Whether `pf update` has helper copies to refresh from this directory. */
function hasRepoTools(ctx: Context): boolean {
  return !!findVersionsRoot(ctx.cwd) || (!!ctx.repo && tasksCopies(ctx.repo.root).length > 0);
}

/**
 * Refresh the repo's copies of the stack helpers (the version CLI and the pnpm helper) from the ones that ship
 * with pf (`@pulpfixer/skill-*`). Never installs a helper (pf repo does), never touches versions.json or package.json, never commits. `check` only reports.
 */
function refreshRepoTools(ctx: Context, dryRun: boolean, check = false): number {
  const r = reporter(out());
  const write = !dryRun && !check;
  const would = check ? 'can update' : 'would update';

  const verRoot = findVersionsRoot(ctx.cwd);
  if (verRoot) {
    r.step('Repo versioning CLI');
    const source = resolveVerCli();
    const latest = cliRevision(source);
    const copies = verCopies(verRoot);
    if (!copies.length) r.info(`no copy of the ver CLI in ${verRoot}: pf ver uses its own copy (revision ${latest})`);
    for (const rel of copies) {
      const file = path.join(verRoot, rel);
      const mine = cliRevision(file);
      if (latest > mine) {
        if (!write) r.info(`${would} ${rel} from revision ${mine} to ${latest}`);
        else {
          fs.copyFileSync(source, file);
          r.ok(`updated ${rel} from revision ${mine} to ${latest} (not committed)`);
        }
      } else if (latest === mine) r.ok(`${rel} is current (revision ${mine})`);
      else r.info(`${rel} is newer (revision ${mine}) than pf's copy (revision ${latest}): not overwritten`);
    }
  }

  const pnpmRoot = ctx.repo?.root ?? verRoot;
  const helpers = pnpmRoot ? tasksCopies(pnpmRoot) : [];
  if (pnpmRoot && helpers.length) {
    r.step('Repo pnpm helper');
    const source = resolveTasksHelper();
    const text = readText(source);
    for (const rel of helpers) {
      if (readText(pnpmRoot, rel) === text) r.ok(`${rel} is current`);
      else if (!write) r.info(`${would} ${rel}`);
      else {
        fs.copyFileSync(source, path.join(pnpmRoot, rel));
        r.ok(`updated ${rel} (not committed; pf repo rewires package.json if the helper gained commands)`);
      }
    }
  }
  return 0;
}

/**
 * Plugins, skills and the suite extensions in Cursor (the pulpfixer extension) follow pf: `pf update` updates them too. The version and
 * pnpm skills ship with pf (pinned packages), so an old registry install of them in ~/.pf/skills is removed and
 * copies of them that the user installed elsewhere (`pf skill install`) are refreshed from pf.
 */
async function refreshAddons(check: boolean, dryRun: boolean, features = true, yes = false): Promise<number> {
  const r = reporter(out());
  r.step('Plugins');
  const plugins = await updatePlugins([], { check, dryRun });
  r.step('Skills');
  const stack = retireStackSkills({ check, dryRun });
  const skills = updateSkills([], { check, dryRun });
  // After `npm install -g` the running code is the old pf: the suite step is then handed to the new binary (`--features-only`),
  // because it rebuilds the pulpfixer service from the Swift sources the *new* pf ships (and moves an old window switcher helper into it).
  let extensions = 0;
  if (features) {
    r.step('Cursor extensions and suite features');
    extensions = await updateSuiteFeatures({ check, dryRun, yes });
  }
  return plugins || stack || skills || extensions;
}

/**
 * `pf update --status [--json] [--cached]`: is there a newer pf? Changes nothing. It asks the registry (and keeps the
 * answer in `state.json`, like `pf update`), or with `--cached` only reads the last answer, which is what the pulpfixer
 * service uses to see that an update it opened has finished. With `--json` it prints an `UpdateStatus` and exits 0
 * whenever it could print one (an unreachable registry is the `error` field); without it, a line, and 1 on an error.
 */
export function updateStatusCommand(current: string, opts: { cached: boolean; json: boolean }): number {
  let status: UpdateStatus;
  if (opts.cached) {
    status = updateStatus(current, cachedLatest(), cachedCheckedAt());
  } else {
    const found = fetchLatest();
    const now = Date.now();
    if (found.version) {
      writeHomeFile('state.json', JSON.stringify({ checkedAt: now, latest: found.version }));
      status = updateStatus(current, found.version, now);
    } else {
      status = updateStatus(current, cachedLatest(), cachedCheckedAt(), found.error ?? 'registry unreachable');
    }
  }
  if (opts.json) {
    process.stdout.write(JSON.stringify(status) + '\n');
    return 0;
  }
  const c = out();
  if (status.error) process.stdout.write(`${c.red('✖')} could not reach ${REGISTRY_URL}: ${status.error}\n`);
  else if (status.available) process.stdout.write(`${c.yellow('!')} v${status.latest} is available (you have v${status.current})\n`);
  else process.stdout.write(`${c.green('✔')} pf v${status.current} is the latest\n`);
  return status.error ? 1 : 0;
}

export const updateCommand: Command = {
  name: 'update',
  summary: 'Update pf, its plugins, suite extensions, installed skills and this repo\'s copies of the version and pnpm helpers from cellars',
  group: 'Tools',
  usage: 'pf update [--check] [--yes] [--dry-run]  |  pf update --status [--json] [--cached]',
  async run(ctx, args) {
    const rest = [...args];
    if (takeFlag(rest, '--status')) {
      // before anything else: a status only reads, whatever other flag came with it (the service passes --check too,
      // so a pf that predates --status reports instead of updating)
      return updateStatusCommand(ctx.version, { cached: takeFlag(rest, '--cached'), json: takeFlag(rest, '--json') });
    }
    const check = takeFlag(rest, '--check');
    const yes = takeFlag(rest, '--yes', '-y');
    const dryRun = takeFlag(rest, '--dry-run', '-n');
    const repoOnly = takeFlag(rest, '--repo-only');
    const featuresOnly = takeFlag(rest, '--features-only');
    const c = out();
    const r = reporter(c);

    if (repoOnly) return refreshRepoTools(ctx, dryRun, check);
    if (featuresOnly) {
      r.step('Cursor extensions and suite features');
      return updateSuiteFeatures({ check, dryRun, yes });
    }

    r.step('pf');
    const found = fetchLatest();
    if (!found.version) {
      r.fail(`could not reach ${REGISTRY_URL}: ${found.error}`);
      r.info('Check NPM_TOKEN and the auth line in ~/.npmrc (pf setup fixes the latter)');
      await refreshAddons(check, dryRun, true, yes);
      refreshRepoTools(ctx, dryRun, check);
      return 1;
    }
    writeHomeFile('state.json', JSON.stringify({ checkedAt: Date.now(), latest: found.version }));
    const cmp = compareVersions(found.version, ctx.version);
    if (cmp <= 0) {
      r.ok(`pf v${displayVersion()} is the latest${cmp < 0 ? ` (registry has v${displayVersion(found.version)})` : ''}`);
      const skills = await refreshAddons(check, dryRun, true, yes);
      return refreshRepoTools(ctx, dryRun, check) || skills;
    }
    r.warn(`v${displayVersion(found.version)} is available (you have v${displayVersion()})`);
    if (check) {
      const skills = await refreshAddons(true, dryRun, true, yes);
      return refreshRepoTools(ctx, dryRun, true) || skills;
    }
    if (!(yes || (await confirm(`Install pf v${displayVersion(found.version)} now?`, true, { flag: '--yes' })))) {
      r.info('skipped');
      return await refreshAddons(false, dryRun, true, yes);
    }
    const code = await runCmd(
      { argv: ['npm', 'install', '-g', `${PACKAGE_NAME}@latest`, '--registry', REGISTRY_URL] },
      { dryRun },
    );
    if (code !== 0) {
      r.fail('npm install failed (a global prefix owned by root needs sudo, or fix its permissions)');
      return code;
    }
    if (!dryRun) r.ok(`updated to v${displayVersion(found.version)}`);
    const addons = await refreshAddons(false, dryRun, false, yes);
    if (dryRun) return addons || (await updateSuiteFeatures({ dryRun }));
    // The suite features (the pulpfixer service) and the repo refresh must use the new version's files, so hand over to the new binary.
    const features = await runCmd({ argv: ['pf', 'update', '--features-only', ...(yes ? ['--yes'] : [])], cwd: ctx.cwd }, { quiet: true });
    const skills = addons || features;
    if (hasRepoTools(ctx)) return (await runCmd({ argv: ['pf', 'update', '--repo-only'], cwd: ctx.cwd }, { quiet: true })) || skills;
    return skills;
  },
};
