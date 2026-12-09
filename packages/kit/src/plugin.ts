import type { Tool } from './agent-tool.js';
import type { DbDriver } from './db.js';
import type { AnyIoAdapter } from './io.js';
import type { AnyTextDetector } from './text-detector.js';
import type { Command, Entry } from './types.js';
import type { Context } from './context.js';

/**
 * The plugin interface revision this kit implements. pf refuses a plugin that asks for a newer one.
 * Revision 2 added `dbDrivers`, revision 3 `ioAdapters` (and `textDetectors`, additive).
 */
export const PLUGIN_API = 3;

/**
 * A plugin bundles related commands (and optional menu entries) that live outside the core
 * command set. Built-in ones are packages under `packages/plugin-<name>` listed in core's
 * `src/plugins/index.ts`; users add others from the registry (`pf plugin install <name>`), where a
 * plugin is the package `@pf-plugins/<name>` whose entry point default-exports a `Plugin`.
 */
export interface Plugin {
  name: string;
  /** Plugin interface revision the plugin was written for (default 1). */
  api?: number;
  summary: string;
  commands: Command[];
  /** Entries this plugin adds to the `pf` menu and `pf list`. */
  entries?(ctx: Context): Entry[];
  /**
   * Entries shown only when pf is running inside this package's own repo (a pipe or query package
   * checkout). One per pipe or query, plus a dry-run twin where the command writes. The ordinary
   * `entries` list is not shown there.
   */
  own?(ctx: Context): Entry[];
  /** Tools this plugin serves to agent CLIs through `pf mcp`. A built-in tool of the same name wins. */
  tools?(ctx: Context): Tool[];
  /** Database drivers this plugin adds for `pf db` (needs `api: 2`). See `@pulpfixer/kit/db`. */
  dbDrivers?: DbDriver[];
  /** IO adapters this plugin adds for pipes (needs `api: 3`). See `@pulpfixer/kit/io`. */
  ioAdapters?: AnyIoAdapter[];
  /** Text detectors this plugin adds for the `scrub` anonymization rule (needs `api: 3`). See `@pulpfixer/kit/text-detector`. */
  textDetectors?: AnyTextDetector[];
}
