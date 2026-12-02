import { parseHotkey, type Hotkey } from '@pulpfixer/kit/hotkey';
import { suiteSetting } from '@pulpfixer/kit/suite-settings';
import { featureRecorded } from '../suitestate.js';

/**
 * The modules the pulpfixer service runs. The service (`assets/service/*.swift`) is a menu bar app that starts the
 * modules `service.json` names; this registry is the TypeScript side: what `pf service` lists and what pf writes
 * into `service.json` for each. A new module is a class in `assets/service/<name>.swift`, a line in `knownModules()`
 * in `service.swift` and one entry here (plus a field in `ModuleOptions` when it takes options).
 *
 * A module gets its data from pf commands (the switcher runs `pf switcher list --json`): the app holds no repo logic,
 * and a module never reads or writes user data on its own.
 */
export interface ServiceModuleDef {
  /** The key in `service.json` `modules`, and the module id in the app. */
  id: string;
  summary: string;
  /** The options pf writes for it. Plain JSON, nothing secret. */
  config(): Record<string, unknown>;
}

/** The hotkey in effect (saved setting, else the default). The setting is validated when saved, so this does not fail. */
export function currentHotkey(): Hotkey {
  const parsed = parseHotkey(suiteSetting('switcherHotkey')!.value);
  if ('error' in parsed) throw new Error(parsed.error);
  return parsed.hotkey;
}

/** Minutes between two registry checks of the `updates` module (the app clamps anything below 15; 0 = only from the menu). */
export const UPDATE_CHECK_MINUTES = 360;

/**
 * The panel's tunables (`modules.switcher.ui` in `service.json`). The app has the same defaults and clamps what it
 * reads, so changing one is a pf update and a restart of the service, never a rebuild (a rebuild would make macOS forget
 * the permissions the app was given).
 */
export const SWITCHER_UI = { maxPinnedOnTop: 5, maxChromeTabs: 40, maxRows: 8, width: 580 } as const;

/** Only a link that opens a System Settings pane is ever opened by the app. */
export const SETTINGS_LINK_PREFIX = 'x-apple.systempreferences:';

/**
 * Where the service sends the user to give it a permission (`links` in `service.json`). Data and not code, so macOS
 * moving a pane is a pf update, not a rebuild.
 */
export const SETTINGS_LINKS = {
  /** Privacy & Security > Automation: whether pulpfixer may control Google Chrome. */
  automation: `${SETTINGS_LINK_PREFIX}com.apple.preference.security?Privacy_Automation`,
  /** General > Login Items & Extensions: "Allow in the Background". */
  loginItems: `${SETTINGS_LINK_PREFIX}com.apple.LoginItems-Settings.extension`,
  /** Privacy & Security > Accessibility (the service does not ask for it today). */
  accessibility: `${SETTINGS_LINK_PREFIX}com.apple.preference.security?Privacy_Accessibility`,
} as const;

export const SERVICE_MODULES: ServiceModuleDef[] = [
  {
    id: 'switcher',
    summary: 'global hotkey that switches between Cursor windows (pf switcher)',
    config() {
      const h = currentHotkey();
      // `chrome` only once `pf suite enable chrome` was run: the panel then asks `pf chrome windows --json` for its Chrome category
      return { hotkey: { modifiers: h.modifiers, keyCode: h.keyCode, text: h.text }, ...(featureRecorded('chrome') ? { chrome: true } : {}), ui: { ...SWITCHER_UI } };
    },
  },
  {
    id: 'updates',
    summary: 'checks every few hours for a newer pf and badges the menu bar icon (pf update --status)',
    config() {
      return { intervalMinutes: UPDATE_CHECK_MINUTES };
    },
  },
];

/** `modules` of `service.json`: every module this pf knows, with its options. */
export function modulesConfig(modules: ServiceModuleDef[] = SERVICE_MODULES): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const m of modules) result[m.id] = m.config();
  return result;
}
