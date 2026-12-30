import type { Plugin } from '@pulpfixer/kit/plugin';
import { NAME, projectCommand, projectEntries, SUMMARY } from './commands.js';

/**
 * What pf loads when it runs in this repo (`pf {{name}} ...`, the menu, `pf actions`): the project's command and
 * its entries. The jobs are in `anon.project.json`; the code here only reads it and runs it.
 */
const command = projectCommand();

const plugin: Plugin = {
  name: NAME,
  api: 3,
  summary: SUMMARY,
  commands: [command],
  entries: (ctx) => [{ name: NAME, summary: SUMMARY, group: command.group, run: () => command.run(ctx, []) }],
  own: (ctx) => projectEntries(ctx),
};

export default plugin;
