/**
 * The API for pipe packages (`@pulpfixer/pipe-<name>`): `eventbridgeSink` declares Amazon EventBridge as an
 * output, one event per row (see `@pulpfixer/plugin-io/api` for `definePipes` and the chain helpers).
 * Also what `@pulpfixer/plugin-cri` builds on: the checked event entry and the `put-events` sender, and
 * what `@pulpfixer/plugin-mount` builds on: the exchange bucket settings and the AWS profile list.
 */
export { eventbridgeAdapter, eventbridgeSink, MAX_BUFFERED_EVENTS, type EventBridgeSinkConfig } from './adapter.js';
export {
  buildEntry,
  checkTarget,
  describeFailure,
  EventsError,
  sendEntries,
  type EventInput,
  type PutEntry,
  type SendOptions,
  type SendReport,
} from './events.js';
export { hasAws, type AwsTarget } from './aws.js';
/** What `@pulpfixer/plugin-mount` builds on: the exchange bucket and the profiles in `~/.aws/config`. */
export { isBucketName, loadExchange, normalizePrefix, type ExchangeConfig } from './exchange.js';
export { awsConfigPath, listAwsProfiles, matchProfiles, type AwsProfileInfo, type LinkCandidate, type RepoHints } from './awsconfig.js';
