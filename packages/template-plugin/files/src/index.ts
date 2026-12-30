import type { Plugin } from '@pulpfixer/kit/plugin';
import { greeting } from './hello.js';

/**
 * pf loads this when `@pf-plugins/{{name}}` is installed (`pf plugin install {{name}}`) and adds its commands
 * after every built-in one: a plugin never shadows a built-in command.
 *
 * A plugin can also bring (add them here when the plugin needs them):
 * - `entries(ctx)`: lines in the `pf` menu and `pf list`;
 * - `tools(ctx)`: tools for the coding agent (`pf mcp`), named `pf_<plugin>_<verb>`;
 * - `api: 2` with `dbDrivers`, or `api: 3` with `ioAdapters` (a plugin that only has commands needs no `api`).
 */
const plugin: Plugin = {
  name: '{{name}}',
  summary: '{{summary}}',
  commands: [
    {
      name: '{{name}}',
      summary: 'Say hello (replace with your own command)',
      group: 'Tools',
      usage: 'pf {{name}} [<who>]',
      async run(_ctx, args) {
        const who = args.find((a) => !a.startsWith('-'));
        process.stdout.write(`${greeting(who)}\n`);
        return 0;
      },
    },
  ],
};

export default plugin;
