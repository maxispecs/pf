import type { Entry } from '@pulpfixer/kit/types';
import type { Plugin } from '@pulpfixer/kit/plugin';
import { chromeCommand } from './commands/chrome.js';

/**
 * Google Chrome windows and tabs through AppleScript (macOS): `pf chrome` lists them and brings one to the front. The
 * pulpfixer service's switcher runs `pf chrome windows --json` and `pf chrome focus` for its Chrome category, which
 * `pf suite enable chrome` turns on. No agent or MCP tools: tab titles are user data.
 */
export const chromePlugin: Plugin = {
  name: 'chrome',
  summary: 'Google Chrome windows and tabs: list and switch (macOS)',
  commands: [chromeCommand],
  entries(ctx): Entry[] {
    if (process.platform !== 'darwin') return [];
    return [
      {
        name: 'chrome',
        summary: 'Google Chrome windows and tabs',
        group: 'Tools',
        detail: 'list the open windows, bring one to the front',
        run: () => chromeCommand.run(ctx, []),
      },
    ];
  },
};

export { CHROME_SCHEMA, focusChrome, hostOf, listChrome, parseChromeList } from './chrome.js';
export type { ChromeList, ChromeTab, ChromeWindow } from './chrome.js';
