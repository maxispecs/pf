import os from 'node:os';
import path from 'node:path';
import { SHORT_NAME } from '@pulpfixer/kit/config';
import { pluginSettings, savePluginSettings } from '@pulpfixer/kit/plugin-settings';
import { isBucketName, normalizePrefix } from '@pulpfixer/plugin-aws/api';

/** A saved mount: a bucket (and a folder in it) read through one AWS profile, shown at `dir`. */
export interface MountDef {
  name: string;
  bucket: string;
  /** Key prefix with a trailing slash, or empty for the bucket root. */
  prefix: string;
  /** A profile name in `~/.aws/config`. Never a key or token. */
  profile: string;
  region?: string;
  /** Absolute folder to mount on. Default `<parent>/<name>`, see `mountDir`. */
  dir?: string;
  /** Default true: a write is a whole-object upload, so it has to be asked for. */
  readOnly: boolean;
}

export class MountError extends Error {
  constructor(
    message: string,
    readonly hint?: string,
  ) {
    super(message);
    this.name = 'MountError';
  }
}

const SETTINGS = 'mount';

const AWS_PROFILE_RE = /^[A-Za-z0-9][\w.@+-]{0,127}$/;
const REGION_RE = /^[a-z]{2}(-[a-z]+)+-\d{1,2}$/;
/** Characters a prefix may hold. No `:` or `,` (they end a part of the rclone connection string), no control characters. */
const PREFIX_RE = /^[\w.\-/ ()!*'+@=$&]*$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

export const checkName = (v: string): string | null => (SHORT_NAME.test(v) ? null : 'use lowercase letters, digits and dashes, starting with a letter (40 characters at most)');
export const checkProfile = (v: string): string | null => (AWS_PROFILE_RE.test(v) ? null : 'an AWS profile name is letters, digits and . _ - @ +, and does not start with a symbol');
export const checkRegion = (v: string): string | null => (REGION_RE.test(v) ? null : 'a region looks like eu-west-1');

/** The prefix as saved: a trailing slash, no leading one. Throws on a value that would not be a plain key prefix. */
export function checkPrefix(v: string): string {
  const p = normalizePrefix(v);
  if (!PREFIX_RE.test(p) || CONTROL.test(p)) throw new MountError(`the folder "${v}" has characters that are not allowed (no : or , and no control characters)`);
  if (p.split('/').some((s) => s === '.' || s === '..')) throw new MountError(`the folder "${v}" may not contain . or .. segments`);
  return p;
}

/** Validate and normalize a definition. Throws `MountError` naming the field. */
export function validateMount(input: { name: string; bucket: string; prefix?: string | undefined; profile: string; region?: string | undefined; dir?: string | undefined; readOnly?: boolean | undefined }): MountDef {
  const bad = (field: string, why: string): never => {
    throw new MountError(`${field}: ${why}`);
  };
  const name = input.name.trim();
  const nameProblem = checkName(name);
  if (nameProblem) bad('name', nameProblem);
  const bucket = input.bucket.trim();
  if (!isBucketName(bucket)) bad('bucket', 'enter a valid S3 bucket name (3-63 characters: lowercase letters, digits, . and -)');
  const profile = input.profile.trim();
  const profileProblem = checkProfile(profile);
  if (profileProblem) bad('profile', profileProblem);
  const region = input.region?.trim();
  if (region) {
    const p = checkRegion(region);
    if (p) bad('region', p);
  }
  const dir = input.dir?.trim();
  if (dir) {
    if (CONTROL.test(dir)) bad('dir', 'no control characters');
    if (!path.isAbsolute(dir)) bad('dir', 'give an absolute folder');
    if (dir.startsWith('-')) bad('dir', 'a folder may not start with a dash');
  }
  return {
    name,
    bucket,
    prefix: checkPrefix(input.prefix ?? ''),
    profile,
    ...(region ? { region } : {}),
    ...(dir ? { dir: path.resolve(dir) } : {}),
    readOnly: input.readOnly ?? true,
  };
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

function rawMounts(): Record<string, unknown> {
  const m = pluginSettings(SETTINGS).mounts;
  return isObj(m) ? m : {};
}

export interface LoadedMounts {
  mounts: MountDef[];
  /** Entries in the file that do not validate. They are left where they are, never rewritten. */
  problems: { name: string; message: string }[];
}

/** The saved mounts (`plugins.mount.mounts` in `~/.pf/config.json`), by name. */
export function loadMounts(): LoadedMounts {
  const mounts: MountDef[] = [];
  const problems: LoadedMounts['problems'] = [];
  for (const [name, v] of Object.entries(rawMounts())) {
    try {
      if (!isObj(v)) throw new MountError('not an object');
      const str = (k: string): string | undefined => (typeof v[k] === 'string' ? (v[k] as string) : undefined);
      mounts.push(
        validateMount({
          name,
          bucket: str('bucket') ?? '',
          prefix: str('prefix'),
          profile: str('profile') ?? '',
          region: str('region'),
          dir: str('dir'),
          readOnly: v.readOnly === false ? false : true,
        }),
      );
    } catch (e) {
      problems.push({ name, message: e instanceof Error ? e.message : String(e) });
    }
  }
  mounts.sort((a, b) => a.name.localeCompare(b.name));
  return { mounts, problems };
}

export function findMount(name: string): MountDef | undefined {
  return loadMounts().mounts.find((m) => m.name === name);
}

/** Save one mount, keeping every other entry (valid or not) as it is. False when `~/.pf` is not writable. */
export function saveMount(def: MountDef): boolean {
  const { name, ...rest } = def;
  return savePluginSettings(SETTINGS, { mounts: { ...rawMounts(), [name]: rest } });
}

/** Remove a mount by name. False when there was none. Throws `MountError` when the file cannot be written. */
export function removeMount(name: string): boolean {
  const all = rawMounts();
  if (!Object.hasOwn(all, name)) return false;
  const { [name]: _gone, ...rest } = all;
  if (!savePluginSettings(SETTINGS, { mounts: rest })) throw new MountError('could not write the pf config');
  return true;
}

/** The folder a mount is shown on: its own `dir`, else `<parent>/<name>` where the parent is `PF_MOUNT_DIR` or `~/mnt`. */
export function mountDir(def: Pick<MountDef, 'name' | 'dir'>, env: NodeJS.ProcessEnv = process.env, home = os.homedir()): string {
  if (def.dir) return def.dir;
  const parent = env.PF_MOUNT_DIR?.trim();
  return path.join(parent && path.isAbsolute(parent) ? parent : path.join(home, 'mnt'), def.name);
}
