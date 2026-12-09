import type { Plugin } from '@pulpfixer/kit/plugin';
import { s3Adapter } from './adapter.js';

export * from './api.js';

/**
 * S3 for pipes: the `s3` IO adapter (a source for one object or a prefix, a sink that uploads when the pipe
 * has worked). It has no commands and no agent tools: objects hold user data. Pipe packages use `s3Source` /
 * `s3Sink` from `@pulpfixer/plugin-s3/api`.
 */
export const s3Plugin: Plugin = {
  name: 's3',
  api: 3,
  summary: 'Read and write objects in Amazon S3: the s3 adapter for pipes',
  commands: [],
  ioAdapters: [s3Adapter],
};
