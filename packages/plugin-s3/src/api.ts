/**
 * The API for pipe packages (`@pulpfixer/pipe-<name>`) and projects: `s3Source` and `s3Sink` declare an S3
 * object (or a prefix of them) as an input or an output (see `@pulpfixer/plugin-io/api` for `definePipes`).
 */
export { s3Adapter, s3Source, s3Sink, S3_MODES, DEFAULT_MAX_BYTES, DEFAULT_MAX_OBJECTS, type S3Config, type S3Mode, type S3SinkConfig, type S3SourceConfig } from './adapter.js';
export { S3Error } from './target.js';
