import type { Entry } from '@pulpfixer/kit/types';
import type { Plugin } from '@pulpfixer/kit/plugin';
import { likeyCommand } from './commands/likey.js';
import { serviceCommand } from './commands/service.js';
import { suiteCommand } from './commands/suite.js';
import { switcherCommand } from './commands/switcher.js';
import { sysCommand } from './commands/sys.js';

export {
  CURSOR_FEATURE,
  LEGACY_PF_EXTENSIONS,
  PF_EXTENSION,
  PF_EXTENSION_PACKAGE,
  enableFeatures,
  featureStatuses,
  installSuite,
  pfExtensionStatus,
  updateSuiteExtensions,
  updateSuiteFeatures,
  type PfExtensionStatus,
} from './suite.js';

export { systemVersions, type SystemVersions } from './versions.js';

/**
 * `pf sys`: apply standard configuration presets to apps on this machine, starting with Cursor
 * (extensions and settings). The app adapters live here (`apps/`); the presets themselves are
 * separate data packages, `@pulpfixer/preset-<name>`, fetched at their latest version on every
 * apply, so they are published on their own and do not ship inside pf.
 */
export const systemPlugin: Plugin = {
  name: 'system',
  summary: 'Apply standard app configuration presets (pf sys)',
  commands: [sysCommand, suiteCommand, serviceCommand, switcherCommand, likeyCommand],
  entries(ctx): Entry[] {
    return [
      {
        name: 'sys',
        summary: 'Apply standard app configuration (Cursor)',
        group: 'Tools',
        detail: 'pf sys list, diff and apply',
        run: () => sysCommand.run(ctx, []),
      },
      {
        name: 'suite',
        summary: 'The pulpfixer suite: enable Cursor setup and optional Obsidian',
        group: 'Tools',
        detail: 'pf suite list and enable',
        run: () => suiteCommand.run(ctx, []),
      },
      {
        name: 'service',
        summary: 'The pulpfixer background service and its modules, like the Cursor window switcher (macOS)',
        group: 'Tools',
        detail: 'pf service status, install, uninstall and restart',
        run: () => serviceCommand.run(ctx, []),
      },
      {
        name: 'switcher',
        summary: 'Cursor windows with each project\'s logo and tone color; the switcher hotkey',
        group: 'Tools',
        detail: 'pf switcher list and config',
        run: () => switcherCommand.run(ctx, []),
      },
    ];
  },
};
