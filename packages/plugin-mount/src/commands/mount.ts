import type { Context } from '@pulpfixer/kit/context';
import { loadUserConfig } from '@pulpfixer/kit/config';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { pick, multiPick, type PickItem } from '@pulpfixer/kit/ui/picker';
import { ask } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, table, termLine } from '@pulpfixer/kit/ui/text';
import { interactive, takeFlag, takeOption } from '@pulpfixer/kit/util';
import { listAwsProfiles, loadExchange } from '@pulpfixer/plugin-aws/api';
import { mountCandidates, suggestMountName, type MountCandidate } from '../candidates.js';
import { checkName, checkProfile, checkRegion, findMount, loadMounts, mountDir, MountError, removeMount, saveMount, validateMount, type MountDef } from '../config.js';
import { mountedAt } from '../rclone.js';
import { mountDown, mountStatus, mountUp, realDeps, type MountDeps } from '../service.js';

const USAGE_LIST = 'pf mount [list] [--json]';
const USAGE_ADD =
  'pf mount add [<name>] [--bucket b] [--profile p] [--prefix folder] [--region r] [--dir folder] [--write] [--dry-run]';
const USAGE_UP = 'pf mount up [<name>...] [--dry-run]';
const USAGE_DOWN = 'pf mount down [<name>...] [--dry-run]';
const USAGE_RM = 'pf mount rm <name>';
const USAGE_STATUS = 'pf mount status [--json]';
const USAGE = [USAGE_LIST, USAGE_ADD, USAGE_UP, USAGE_DOWN, USAGE_RM, USAGE_STATUS].join('\n');

/** Raise it when a field of `--json` changes meaning. */
export const MOUNT_SCHEMA = 1;

const usageError = (message: string): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  return 2;
};

function failure(e: unknown): number {
  const c = err();
  if (e instanceof MountError) {
    process.stderr.write(`${badgeLabel('error', c)} ${e.message}\n${e.hint ? `${c.dim('try:')} ${termLine(e.hint, c)}\n` : ''}`);
    return 1;
  }
  throw e;
}

/** The saved mounts; an entry that does not validate is reported on stderr and skipped (never rewritten). */
function saved(): MountDef[] {
  const { mounts, problems } = loadMounts();
  for (const p of problems) process.stderr.write(`${badgeLabel('warning', err())} saved mount "${p.name}" is not valid and is skipped: ${p.message}\n`);
  return mounts;
}

const where = (m: MountDef): string => `${m.bucket}${m.prefix ? `/${m.prefix}` : ''}`;

// ---- list / status ----

function list(args: string[], deps: MountDeps): number {
  const json = takeFlag(args, '--json');
  if (args.length) return usageError(`unexpected argument "${args[0]}". ${termLine(USAGE_LIST, err())}`);
  const mounts = saved();
  const state = new Map(mountStatus(mounts, deps).map((s) => [s.name, s]));
  if (json) {
    const rows = mounts.map((m) => ({ ...m, dir: mountDir(m, deps.env), mounted: state.get(m.name)?.mounted ?? false }));
    process.stdout.write(`${JSON.stringify({ schema: MOUNT_SCHEMA, mounts: rows }, null, 2)}\n`);
    return 0;
  }
  const c = err();
  if (!mounts.length) {
    process.stderr.write(`${c.dim('no mounts yet:')} ${termLine('pf mount add', c)}\n`);
    return 0;
  }
  const rows = mounts.map((m) => [
    m.name,
    state.get(m.name)?.mounted ? c.green('mounted') : c.dim('not mounted'),
    where(m),
    m.profile,
    m.region ?? c.dim('-'),
    m.readOnly ? 'read-only' : 'read-write',
    mountDir(m, deps.env),
  ]);
  process.stdout.write(`${table(['Name', 'State', 'Bucket', 'Profile', 'Region', 'Mode', 'Folder'], rows, out())}\n`);
  return 0;
}

function status(args: string[], deps: MountDeps): number {
  const json = takeFlag(args, '--json');
  if (args.length) return usageError(`unexpected argument "${args[0]}". ${termLine(USAGE_STATUS, err())}`);
  const mounts = saved();
  const rows = mountStatus(mounts, deps);
  const rclone = deps.hasRclone();
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: MOUNT_SCHEMA, platform: deps.platform, rclone, mounts: rows }, null, 2)}\n`);
    return 0;
  }
  const c = err();
  process.stderr.write(`${c.dim('rclone')}  ${rclone ? c.green('installed') : `${c.red('missing')} ${c.dim('(brew install rclone)')}`}\n`);
  if (!rows.length) {
    process.stderr.write(`${c.dim('no mounts yet:')} ${termLine('pf mount add', c)}\n`);
    return 0;
  }
  for (const r of rows) process.stdout.write(`${r.mounted ? c.green('●') : c.dim('○')} ${r.name.padEnd(16)} ${r.mounted ? 'mounted at' : c.dim('would mount at')} ${r.dir}\n`);
  return 0;
}

// ---- add ----

const SKIP = Symbol('manual');

async function pickCandidate(candidates: MountCandidate[]): Promise<MountCandidate | typeof SKIP | null> {
  const items: PickItem<MountCandidate | typeof SKIP>[] = candidates.map((c) => ({
    value: c,
    label: c.label,
    hint: [c.bucket ? `${c.bucket}${c.prefix ? `/${c.prefix}` : ''}` : 'bucket to be chosen', c.region].filter(Boolean).join(', '),
  }));
  items.push({ value: SKIP, label: 'Enter the profile and bucket by hand' });
  return pick('Start from', items);
}

async function add(args: string[], deps: MountDeps): Promise<number> {
  const c = err();
  const dryRun = takeFlag(args, '--dry-run', '-n');
  const write = takeFlag(args, '--write');
  let bucket = takeOption(args, '--bucket');
  let profile = takeOption(args, '--profile');
  let prefix = takeOption(args, '--prefix');
  let region = takeOption(args, '--region');
  const dir = takeOption(args, '--dir');
  let name = args.shift();
  if (args.length) return usageError(`unexpected argument "${args[0]}". ${termLine(USAGE_ADD, c)}`);

  const taken = saved().map((m) => m.name);
  if (interactive()) {
    if (profile === undefined && bucket === undefined) {
      const candidates = mountCandidates({ exchange: loadExchange(), aws: listAwsProfiles(), registered: loadUserConfig().profiles ?? {} });
      if (candidates.length) {
        const chosen = await pickCandidate(candidates);
        if (chosen === null) return 1;
        if (chosen !== SKIP) {
          profile = chosen.profile;
          bucket = chosen.bucket;
          prefix = prefix ?? chosen.prefix;
          region = region ?? chosen.region;
          name = name ?? suggestMountName(chosen, taken);
        }
      }
    }
    if (profile === undefined) {
      const v = await ask('AWS profile', { validate: (s) => (s ? checkProfile(s) : 'a profile is required') });
      if (v === null) return 1;
      profile = v;
    }
    if (bucket === undefined) {
      const v = await ask('Bucket', { placeholder: 'my-bucket', validate: (s) => (s ? null : 'a bucket is required') });
      if (v === null) return 1;
      bucket = v;
    }
    if (prefix === undefined) {
      const v = await ask('Folder in the bucket (optional)', { placeholder: 'bucket root' });
      if (v === null) return 1;
      prefix = v;
    }
    if (region === undefined) {
      const v = await ask('Region (optional)', { placeholder: 'taken from the profile', validate: (s) => (s ? checkRegion(s) : null) });
      if (v === null) return 1;
      region = v || undefined;
    }
    if (name === undefined) {
      const v = await ask('Mount name', { initial: suggestMountName({ source: 'aws', profile, bucket }, taken), validate: (s) => checkName(s) });
      if (v === null) return 1;
      name = v;
    }
  }
  if (name === undefined || bucket === undefined || profile === undefined) {
    return usageError(`a name, --bucket and --profile are required without a terminal: ${termLine(USAGE_ADD, c)}`);
  }

  let def: MountDef;
  try {
    def = validateMount({ name, bucket, prefix, profile, region, dir, readOnly: !write });
  } catch (e) {
    return usageError(e instanceof Error ? e.message : String(e));
  }
  const replaced = taken.includes(def.name);
  const line = `${def.name}: ${where(def)} with profile ${def.profile}${def.region ? ` in ${def.region}` : ''}, ${def.readOnly ? 'read-only' : 'read-write'}, at ${mountDir(def, deps.env)}`;
  if (dryRun) {
    process.stderr.write(`${c.dim('would save')} ${line}\n`);
    return 0;
  }
  if (!saveMount(def)) {
    process.stderr.write(`${badgeLabel('error', c)} could not write the pf config\n`);
    return 1;
  }
  process.stderr.write(`${c.green('✓')} ${replaced ? 'updated' : 'saved'} ${line}\n${c.dim('mount it with')} ${termLine(`pf mount up ${def.name}`, c)}\n`);
  return 0;
}

// ---- up / down ----

/** The mounts a name list stands for; an unknown name is a usage error (null). */
function named(names: string[], all: MountDef[]): MountDef[] | null {
  const out: MountDef[] = [];
  for (const n of names) {
    const m = all.find((x) => x.name === n);
    if (!m) {
      usageError(`no mount named "${n}" (see ${termLine('pf mount list', err())})`);
      return null;
    }
    out.push(m);
  }
  return out;
}

/** With no name: every candidate, or in a terminal with several, the ones the user checks. */
async function choose(names: string[], all: MountDef[], eligible: MountDef[], verb: string): Promise<MountDef[] | null> {
  if (names.length) return named(names, all);
  if (!eligible.length) return [];
  if (eligible.length === 1 || !interactive()) return eligible;
  const picked = await multiPick(
    `Mounts to ${verb}`,
    eligible.map((m) => ({ value: m, label: m.name, hint: where(m) })),
    { defaults: eligible },
  );
  return picked;
}

async function up(args: string[], deps: MountDeps): Promise<number> {
  const c = err();
  const dryRun = takeFlag(args, '--dry-run', '-n');
  const unknown = args.find((a) => a.startsWith('-'));
  if (unknown) return usageError(`unknown option ${unknown}. ${termLine(USAGE_UP, c)}`);
  const all = saved();
  const points = mountStatus(all, deps);
  const down = all.filter((m) => !points.find((p) => p.name === m.name)?.mounted);
  const chosen = await choose(args, all, down, 'mount');
  if (chosen === null) return args.length ? 2 : 1; // an unknown name was already reported as a usage error; no names: the pick was cancelled
  if (!chosen.length) {
    if (all.length) {
      process.stderr.write(`${c.dim('everything is mounted already')}\n`);
      return 0;
    }
    process.stderr.write(`${c.dim('no mounts yet:')} ${termLine('pf mount add', c)}\n`);
    return 1;
  }
  let failed = 0;
  for (const m of chosen) {
    try {
      const r = await mountUp(m, deps, { dryRun });
      for (const w of r.warnings) process.stderr.write(`${badgeLabel('warning', c)} ${w}\n`);
      if (r.state === 'already') process.stderr.write(`${c.dim('○')} ${m.name} is already mounted at ${r.dir}\n`);
      else if (r.state === 'mounted') process.stderr.write(`${c.green('✓')} ${m.name} mounted at ${r.dir}${m.readOnly ? ' (read-only)' : ''}  ${c.dim('open it with')} ${termLine(`open ${r.dir}`, c)}\n`);
      else process.stderr.write(`${c.dim(`would mount ${m.name} at ${r.dir} with AWS_PROFILE=${m.profile}`)}\n`);
    } catch (e) {
      failure(e);
      failed++;
    }
  }
  return failed ? 1 : 0;
}

async function downCmd(args: string[], deps: MountDeps): Promise<number> {
  const c = err();
  const dryRun = takeFlag(args, '--dry-run', '-n');
  const unknown = args.find((a) => a.startsWith('-'));
  if (unknown) return usageError(`unknown option ${unknown}. ${termLine(USAGE_DOWN, c)}`);
  const all = saved();
  const points = mountStatus(all, deps);
  const mounted = all.filter((m) => points.find((p) => p.name === m.name)?.mounted);
  const chosen = await choose(args, all, mounted, 'unmount');
  if (chosen === null) return args.length ? 2 : 1; // an unknown name was already reported as a usage error; no names: the pick was cancelled
  if (!chosen.length) {
    process.stderr.write(`${c.dim('nothing is mounted')}\n`);
    return 0;
  }
  let failed = 0;
  for (const m of chosen) {
    try {
      const r = await mountDown(m, deps, { dryRun });
      if (r.state === 'not-mounted') process.stderr.write(`${c.dim('○')} ${m.name} is not mounted\n`);
      else if (r.state === 'unmounted') process.stderr.write(`${c.green('✓')} ${m.name} unmounted from ${r.dir}\n`);
    } catch (e) {
      failure(e);
      failed++;
    }
  }
  return failed ? 1 : 0;
}

// ---- rm ----

function rm(args: string[], deps: MountDeps): number {
  const c = err();
  const name = args.shift();
  if (name === undefined || args.length) return usageError(`usage: ${termLine(USAGE_RM, c)}`);
  const def = findMount(name);
  if (def && mountedAt(deps.mounts(), mountDir(def, deps.env))) {
    process.stderr.write(`${badgeLabel('error', c)} ${name} is still mounted. Unmount it first: ${termLine(`pf mount down ${name}`, c)}\n`);
    return 1;
  }
  try {
    if (!removeMount(name)) {
      process.stderr.write(`${badgeLabel('error', c)} no mount named "${name}" (see pf mount list)\n`);
      return 1;
    }
  } catch (e) {
    return failure(e);
  }
  process.stderr.write(`${c.green('✓')} removed the ${name} mount ${c.dim('(the folder and the bucket are untouched)')}\n`);
  return 0;
}

export function createMountCommand(makeDeps: () => MountDeps = realDeps): Command {
  return {
    name: 'mount',
    summary: 'Mount S3 buckets as folders in Finder',
    group: 'Tools',
    usage: USAGE,
    async run(_ctx: Context, args: string[]) {
      const rest = [...args];
      const sub = rest[0];
      if (sub === 'help' || sub === '--help' || sub === '-h') {
        process.stderr.write(
          `${termLine(USAGE, err())}\n${err().dim(
            'A mount is a bucket (and folder) read through an AWS profile from ~/.aws/config, shown at ~/mnt/<name> (PF_MOUNT_DIR changes the parent).\nIt runs rclone nfsmount (brew install rclone), read-only unless added with --write. No key is saved, only the profile name.',
          )}\n`,
        );
        return 0;
      }
      if (sub === undefined || sub === 'list' || sub.startsWith('--')) {
        if (sub === 'list') rest.shift();
        return list(rest, makeDeps());
      }
      rest.shift();
      try {
        if (sub === 'add') return await add(rest, makeDeps());
        if (sub === 'up' || sub === 'mount') return await up(rest, makeDeps());
        if (sub === 'down' || sub === 'umount' || sub === 'unmount') return await downCmd(rest, makeDeps());
        if (sub === 'rm' || sub === 'remove') return rm(rest, makeDeps());
        if (sub === 'status') return status(rest, makeDeps());
      } catch (e) {
        return failure(e);
      }
      return usageError(`unknown subcommand "${sub}". ${termLine(USAGE, err())}`);
    },
  };
}

export const mountCommand: Command = createMountCommand();
