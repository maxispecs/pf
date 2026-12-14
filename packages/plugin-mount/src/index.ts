import type { Plugin } from '@pulpfixer/kit/plugin';
import type { Entry } from '@pulpfixer/kit/types';
import { mountCommand } from './commands/mount.js';
import { loadMounts } from './config.js';

export { mountCandidates, suggestMountName, type MountCandidate } from './candidates.js';
export { loadMounts, mountDir, validateMount, MountError, type MountDef } from './config.js';
export { mountArgv, mountEnv, parseMounts, remoteSpec, unmountArgvs } from './rclone.js';

/**
 * `pf mount`: S3 buckets as folders in Finder. A mount is a name, a bucket (and folder), an AWS profile and
 * a folder to show it on, saved in `plugins.mount.mounts` of `~/.pf/config.json` (no secret: only the profile
 * name). The mount itself is `rclone nfsmount` with the remote given as a connection string, so no rclone config
 * file is written. The exchange bucket (`pf s3 --setup`) and the profiles of `~/.aws/config` come from
 * plugin-aws's `/api`. No agent tools: bucket contents are user data.
 */
export const mountPlugin: Plugin = {
  name: 'mount',
  summary: 'Mount S3 buckets as folders in Finder (pf mount)',
  commands: [mountCommand],
  entries(ctx): Entry[] {
    let detail = 'pf mount add: a bucket and an AWS profile';
    try {
      const n = loadMounts().mounts.length;
      if (n) detail = `${n} mount${n === 1 ? '' : 's'}: pf mount up, down and status`;
    } catch {
      detail = 'pf mount';
    }
    return [
      {
        name: 'mount',
        summary: 'Mount S3 buckets as Finder folders',
        group: 'Tools',
        detail,
        run: () => mountCommand.run(ctx, []),
      },
    ];
  },
};
