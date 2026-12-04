import type { Plugin } from '@pulpfixer/kit/plugin';
import { excelAdapter } from './adapter.js';
import { excelCommand } from './commands/excel.js';

export * from './api.js';
export { excelCommand } from './commands/excel.js';

/**
 * Excel workbooks for pipes: the `excel` IO adapter (a streaming, typed source; a sink that writes a new
 * `.xlsx` and moves it into place only when the pipe has worked) and `pf excel sheets|columns|show` to look
 * at a file. Pipe packages use `excelSource` / `excelSink` from `@pulpfixer/plugin-excel/api`. It has no agent
 * tools: workbooks hold user data.
 */
export const excelPlugin: Plugin = {
  name: 'excel',
  api: 3,
  summary: 'Read and write Excel (.xlsx) workbooks: the excel adapter for pipes, pf excel sheets / columns / show',
  commands: [excelCommand],
  ioAdapters: [excelAdapter],
  entries: (ctx) => [{ name: 'excel', summary: 'Look at Excel workbooks: sheets, columns, show', group: 'Tools', run: () => excelCommand.run(ctx, []) }],
};
