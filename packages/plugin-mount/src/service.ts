import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { runCmd } from '@pulpfixer/kit/exec';
import { which } from '@pulpfixer/kit/util';
import { listAwsProfiles } from '@pulpfixer/plugin-aws/api';
import { MountError, mountDir, type MountDef } from './config.js';
import { mountArgv, mountEnv, mountedAt, parseMounts, unmountArgvs, type MountPoint } from './rclone.js';

/** Everything that touches the machine, so tests can stand in for it. */
export interface MountDeps {
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  hasRclone(): boolean;
  /** Names of the profiles in `~/.aws/config`. */
  awsProfiles(): string[];
  /** What is mounted now (the output of `mount`). */
  mounts(): MountPoint[];
  /** Run a command with the given environment; `dryRun` only prints it. Resolves with the exit code. */
  run(argv: string[], env: NodeJS.ProcessEnv, dryRun: boolean): Promise<number>;
  /** The state of a folder: missing, an empty directory, or something else. */
  folder(dir: string): 'missing' | 'empty' | 'busy' | 'file';
  makeDir(dir: string): void;
}

export function realDeps(): MountDeps {
  return {
    platform: process.platform,
    env: process.env,
    hasRclone: () => which('rclone') !== null,
    awsProfiles: () => listAwsProfiles().map((p) => p.name),
    mounts() {
      const r = spawnSync('mount', [], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      return r.status === 0 ? parseMounts(r.stdout) : [];
    },
    run: (argv, env, dryRun) => runCmd({ argv }, { env, dryRun }),
    folder(dir) {
      let st: fs.Stats;
      try {
        st = fs.statSync(dir);
      } catch {
        return 'missing';
      }
      if (!st.isDirectory()) return 'file';
      return fs.readdirSync(dir).length === 0 ? 'empty' : 'busy';
    },
    makeDir: (dir) => void fs.mkdirSync(dir, { recursive: true, mode: 0o700 }),
  };
}

export interface UpResult {
  state: 'mounted' | 'already' | 'dry-run';
  dir: string;
  warnings: string[];
}

/** Mount one saved mount. Throws `MountError` for anything that stops it before or while mounting. */
export async function mountUp(def: MountDef, deps: MountDeps, opts: { dryRun?: boolean } = {}): Promise<UpResult> {
  const dryRun = opts.dryRun === true;
  const dir = mountDir(def, deps.env);
  const warnings: string[] = [];
  if (deps.platform !== 'darwin') throw new MountError('pf mount up works on macOS only', 'the mount command is rclone nfsmount; other systems are not supported yet');
  if (!deps.hasRclone()) {
    // A dry run still shows the command, so the plan can be read before rclone is installed.
    if (!dryRun) throw new MountError('rclone is not installed', 'brew install rclone');
    warnings.push('rclone is not installed (brew install rclone); this is only the command that would run');
  }
  if (!deps.awsProfiles().includes(def.profile)) {
    warnings.push(`the AWS profile "${def.profile}" is not in ~/.aws/config (a profile that only has keys in ~/.aws/credentials still works)`);
  }
  if (mountedAt(deps.mounts(), dir)) return { state: 'already', dir, warnings };
  const state = deps.folder(dir);
  if (state === 'file') throw new MountError(`${dir} is a file, not a folder`);
  if (state === 'busy') throw new MountError(`${dir} is not empty, and a mount would hide what is in it`, 'pick another folder: pf mount add <name> --dir <folder>, or empty this one');
  const argv = mountArgv(def, dir);
  const env = mountEnv(def, deps.env);
  if (!dryRun && state === 'missing') deps.makeDir(dir);
  const code = await deps.run(argv, env, dryRun);
  if (code !== 0) {
    throw new MountError(`rclone exited with ${code}`, `check the profile with: aws sts get-caller-identity --profile ${def.profile}`);
  }
  if (dryRun) return { state: 'dry-run', dir, warnings };
  if (!mountedAt(deps.mounts(), dir)) warnings.push(`rclone finished, but ${dir} is not listed as mounted yet; check with pf mount status`);
  return { state: 'mounted', dir, warnings };
}

export interface DownResult {
  state: 'unmounted' | 'not-mounted' | 'dry-run';
  dir: string;
}

/** Unmount one mount. Throws `MountError` when the system refuses (usually: something still uses the folder). */
export async function mountDown(def: MountDef, deps: MountDeps, opts: { dryRun?: boolean } = {}): Promise<DownResult> {
  const dryRun = opts.dryRun === true;
  const dir = mountDir(def, deps.env);
  if (!mountedAt(deps.mounts(), dir)) return { state: 'not-mounted', dir };
  const attempts = unmountArgvs(dir, deps.platform);
  if (dryRun) {
    await deps.run(attempts[0]!, deps.env, true);
    return { state: 'dry-run', dir };
  }
  for (const argv of attempts) {
    if ((await deps.run(argv, deps.env, false)) === 0) return { state: 'unmounted', dir };
    if (!mountedAt(deps.mounts(), dir)) return { state: 'unmounted', dir };
  }
  throw new MountError(`could not unmount ${dir}`, `close what is using it and run again, or force it: ${deps.platform === 'darwin' ? `diskutil unmount force ${dir}` : `umount -l ${dir}`}`);
}

export interface MountStatus {
  name: string;
  dir: string;
  mounted: boolean;
}

export function mountStatus(defs: MountDef[], deps: MountDeps): MountStatus[] {
  const points = deps.mounts();
  return defs.map((d) => {
    const dir = mountDir(d, deps.env);
    return { name: d.name, dir, mounted: mountedAt(points, dir) !== undefined };
  });
}
