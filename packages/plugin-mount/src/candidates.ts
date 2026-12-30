import type { ProfileConfig } from '@pulpfixer/kit/config';
import { matchProfiles, type AwsProfileInfo, type ExchangeConfig } from '@pulpfixer/plugin-aws/api';
import { checkName } from './config.js';

/** Somewhere to start a new mount: the exchange bucket with its profile, or a profile that has no bucket yet. */
export interface MountCandidate {
  source: 'exchange' | 'registered' | 'aws';
  /** What the list shows: the exchange bucket, a pf profile name or an AWS profile name. */
  label: string;
  /** The profile in `~/.aws/config`. */
  profile: string;
  bucket?: string;
  prefix?: string;
  region?: string;
  account?: string;
}

export interface CandidateInput {
  exchange: ExchangeConfig;
  aws: AwsProfileInfo[];
  registered: Record<string, ProfileConfig>;
}

/**
 * Suggestions in order: the exchange bucket (when `pf s3 --setup` saved one), then profiles pf has
 * registered, then the other profiles in `~/.aws/config`. The exchange profile is not listed twice.
 */
export function mountCandidates(input: CandidateInput): MountCandidate[] {
  const out: MountCandidate[] = [];
  const { exchange } = input;
  if (exchange.bucket) {
    out.push({
      source: 'exchange',
      label: `exchange bucket ${exchange.bucket}`,
      profile: exchange.profile,
      bucket: exchange.bucket,
      ...(exchange.prefix ? { prefix: exchange.prefix } : {}),
      ...(exchange.region ? { region: exchange.region } : {}),
    });
  }
  const ranked = matchProfiles({ accounts: [], regions: [] }, input.aws, input.registered);
  for (const c of ranked) {
    if (exchange.bucket && c.awsProfile === exchange.profile) continue;
    out.push({
      source: c.kind,
      label: c.kind === 'registered' ? `${c.name} (pf profile, AWS ${c.awsProfile})` : `${c.name} (AWS profile)`,
      profile: c.awsProfile,
      ...(c.region ? { region: c.region } : {}),
      ...(c.account ? { account: c.account } : {}),
    });
  }
  return out;
}

/** A mount name for a candidate that is free in `taken`: `exchange`, else the bucket or profile, cleaned up. */
export function suggestMountName(c: Pick<MountCandidate, 'source' | 'bucket' | 'profile'>, taken: string[]): string {
  const raw = c.source === 'exchange' ? 'exchange' : (c.bucket ?? c.profile);
  let base = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36);
  if (!/^[a-z]/.test(base)) base = `s3-${base}`.replace(/-+$/, '');
  if (checkName(base)) base = 's3';
  if (!taken.includes(base)) return base;
  for (let i = 2; i < 100; i++) if (!taken.includes(`${base}-${i}`)) return `${base}-${i}`;
  return `${base}-${Date.now() % 10000}`;
}
