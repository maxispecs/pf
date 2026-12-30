/**
 * The API for pipe packages (`@pulpfixer/pipe-<name>`): `jsonSource` and `jsonSink` declare a JSON file (an array
 * of objects, or JSON Lines) as an input or an output (see `@pulpfixer/plugin-io/api` for `definePipes` and the
 * chain helpers).
 */
export { jsonAdapter, jsonSource, jsonSink, JsonError, JSON_FORMATS, JSON_MODES, MAX_ARRAY_BYTES, type JsonConfig, type JsonFormat, type JsonMode, type JsonSinkConfig, type JsonSourceConfig } from './adapter.js';
