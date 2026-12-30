/**
 * What pipe packages, query packages and scratch bundles import (`@pulpfixer/plugin-mxstudio/api`).
 * `mxSource` and `mxSink` declare a saved project as an input or an output. `rows` reads one resource
 * for a query that wants the rows as its result.
 */
export { mxAdapter, mxSink, mxSource, rows, type MxConfig, type MxSinkConfig, type MxSourceConfig } from './adapter.js';
export { DEFAULT_ORIGIN } from './client.js';
export { MxError } from './errors.js';
export { READ_RESOURCES, WRITE_RESOURCES, type ReadResource, type WriteResource } from './resources.js';
