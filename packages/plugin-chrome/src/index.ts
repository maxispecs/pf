import type { Entry } from '@pulpfixer/kit/types';
import type { Plugin } from '@pulpfixer/kit/plugin';
import { chromeCommand } from './commands/chrome.js';

/**
 * Google Chrome windows and tabs (macOS): `pf chrome` lists them and brings one to the front, through the Chrome bridge
 * extension when it is connected (`bridge.ts`, no macOS permission) and AppleScript otherwise (`pf chrome driver`). The
 * pulpfixer service's switcher runs `pf chrome windows --json`, `pf chrome pin|unpin` and `pf chrome focus` for its
 * Chrome category, which `pf suite enable chrome` turns on. A pinned tab keeps its URL in `~/.pf/chrome/pins.json`
 * (0600) and never prints it. No agent or MCP tools: tab titles and URLs are user data.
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

export { chromeDriver } from './chrome.js';
export { CHROME_SCHEMA, focusChrome, focusPin, hostOf, listChrome, parseChromeList, pinChrome, unpinChrome } from './chrome.js';
export type { ChromeList, ChromePinView, ChromeTab, ChromeWindow } from './chrome.js';
