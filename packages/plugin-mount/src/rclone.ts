import fs from 'node:fs';
import { checkPrefix, checkProfile, checkRegion, MountError, type MountDef } from './config.js';
import { isBucketName } from '@pulpfixer/plugin-aws/api';

/** Environment variables that would make rclone use other credentials than the chosen profile. */
export const CREDENTIAL_VARS = ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_SECURITY_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_REGION', 'AWS_DEFAULT_REGION'];

/**
 * The rclone remote for a mount, as a connection string: `:s3,provider=AWS,env_auth=true,region=r:bucket/prefix`.
 * No rclone config file is written and nothing secret is in it; `env_auth` reads the AWS profile that
 * `mountEnv` selects. Every part is checked again here, because a `:` or `,` in one would end the part.
 */
export function remoteSpec(def: Pick<MountDef, 'bucket' | 'prefix' | 'region'>): string {
  if (!isBucketName(def.bucket)) throw new MountError(`"${def.bucket}" is not a valid bucket name`);
  if (def.region !== undefined) {
    const p = checkRegion(def.region);
    if (p) throw new MountError(`region ${def.region}: ${p}`);
  }
  const prefix = checkPrefix(def.prefix);
  const opts = ['s3', 'provider=AWS', 'env_auth=true', ...(def.region ? [`region=${def.region}`] : [])];
  return `:${opts.join(',')}:${def.bucket}${prefix ? `/${prefix.replace(/\/$/, '')}` : ''}`;
}

/** The environment for the child: the caller's, without other AWS credentials, plus the chosen profile. */
export function mountEnv(def: Pick<MountDef, 'profile' | 'region'>, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const p = checkProfile(def.profile);
  if (p) throw new MountError(`profile ${def.profile}: ${p}`);
  const env: NodeJS.ProcessEnv = { ...base };
  for (const k of CREDENTIAL_VARS) delete env[k];
  env.AWS_PROFILE = def.profile;
  if (def.region) env.AWS_REGION = def.region;
  return env;
}

/** `rclone nfsmount <remote> <dir> ...`. The folder shows in Finder under the mount's name. */
export function mountArgv(def: MountDef, dir: string): string[] {
  if (!dir || dir.startsWith('-')) throw new MountError(`not a usable folder: ${dir}`);
  return [
    'rclone',
    'nfsmount',
    remoteSpec(def),
    dir,
    '--vfs-cache-mode',
    'full',
    '--volname',
    def.name,
    '--daemon',
    ...(def.readOnly ? ['--read-only'] : []),
  ];
}

/** Commands to try in order to unmount a folder on this platform; the first that succeeds wins. */
export function unmountArgvs(dir: string, platform: NodeJS.Platform = process.platform): string[][] {
  if (dir.startsWith('-')) throw new MountError(`not a usable folder: ${dir}`);
  if (platform === 'darwin') return [['diskutil', 'unmount', dir], ['umount', dir]];
  return [['fusermount', '-u', dir], ['umount', dir]];
}

export interface MountPoint {
  source: string;
  dir: string;
  type: string;
}

/**
 * The mount points in the output of `mount`. macOS prints `source on /dir (nfs, nodev, ...)`, Linux
 * `source on /dir type fuse.rclone (rw,...)`. Lines that match neither are ignored.
 */
export function parseMounts(text: string): MountPoint[] {
  const points: MountPoint[] = [];
  for (const line of text.split(/\r?\n/)) {
    const linux = /^(.*?) on (.+) type (\S+) \(/.exec(line);
    if (linux) {
      points.push({ source: linux[1]!, dir: linux[2]!, type: linux[3]! });
      continue;
    }
    const mac = /^(.*?) on (.+) \(([^,)]*)/.exec(line);
    if (mac) points.push({ source: mac[1]!, dir: mac[2]!, type: mac[3]!.trim() });
  }
  return points;
}

const real = (p: string): string => {
  try {
    return fs.realpathSync(p);
  } catch {
    return p;
  }
};

/** The mount point at `dir`, if something is mounted there (symlinks resolved on both sides). */
export function mountedAt(points: MountPoint[], dir: string): MountPoint | undefined {
  const want = real(dir);
  return points.find((p) => p.dir === dir || p.dir === want || real(p.dir) === want);
}
