import type { Entry } from '@pulpfixer/kit/types';
import type { Plugin } from '@pulpfixer/kit/plugin';
import { mxCommand } from './commands/mx.js';
import { mxAdapter } from './adapter.js';
import { loadProjects } from './store.js';

export * from './api.js';

/**
 * MX Studio projects and the `mx` IO adapter. `pf mx` remembers each project (origin, stable id, token
 * reference). Pipes, scratches and queries read and write its entities through the tools API on port 3474
 * (`pnpm api`), not the studio. It has no agent tools: project data is user data.
 */
export const mxstudioPlugin: Plugin = {
  name: 'mxstudio',
  api: 3,
  summary: 'MX Studio projects and the mx adapter: read and write entities through the tools API (pf mx)',
  commands: [mxCommand],
  ioAdapters: [mxAdapter],
  entries(ctx): Entry[] {
    let detail = 'no projects: pf mx add';
    try {
      const n = Object.keys(loadProjects()).length;
      if (n) detail = `${n} project${n === 1 ? '' : 's'}: pf mx`;
    } catch {
      detail = 'projects file unreadable';
    }
    return [{ name: 'mx', summary: 'MX Studio projects: list, add, read and write entities', group: 'Tools', detail, run: () => mxCommand.run(ctx, []) }];
  },
};
