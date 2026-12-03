import type { Plugin } from '@pulpfixer/kit/plugin';
import { jsonAdapter } from './adapter.js';

export * from './api.js';

/**
 * JSON files for pipes: the `json` IO adapter (a source for an array of objects or JSON Lines, a sink that
 * replaces the file only when the pipe has worked). Pipe packages use `jsonSource` / `jsonSink` from
 * `@pulpfixer/plugin-json/api`. It has no commands and no agent tools: files hold user data.
 */
export const jsonPlugin: Plugin = {
  name: 'json',
  api: 3,
  summary: 'Read and write JSON files (an array of objects, or JSON Lines): the json adapter for pipes',
  commands: [],
  ioAdapters: [jsonAdapter],
};
