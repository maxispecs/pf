import type { Palette } from '@pulpfixer/kit/ui/palette';
import { compareVersions } from '@pulpfixer/kit/util';
import type { ExtensionInfo } from './extensions.js';
import { sameJson } from './jsonc.js';
import type { Preset } from './presets.js';

export interface SettingChange {
  key: string;
  /** Current value; undefined when the key is not set. */
  from: unknown;
  to: unknown;
}

/** An extension package whose `.vsix` is to be installed or updated. */
export interface VsixChange {
  pkg: string;
  id: string;
  /** Installed version; null when the extension is not installed. */
  installed: string | null;
  latest: string;
  file: string;
}

/** An installed extension that a suite extension replaces (`pf.extension.replaces`): uninstalled once `by` is in. */
export interface RetireChange {
  id: string;
  /** The suite extension that takes its place. */
  by: string;
}

/**
 * What applying a preset would change. Additive: other settings stay and nothing is uninstalled, except an
 * extension a suite extension says it replaces (a renamed extension), which goes once its successor is installed.
 */
export interface Plan {
  /** Extensions from the preset that are not installed. */
  install: string[];
  /** Settings that are missing or have another value. */
  settings: SettingChange[];
  /** Extension packages whose `.vsix` is missing or older than the registry's. */
  vsix: VsixChange[];
  /** Installed extensions that a suite extension replaces. */
  retire: RetireChange[];
  /** Extension packages already at the registry's version (or newer), for the summary line. */
  vsixOk: number;
  /** Counts that already match, for the summary line. */
  extensionsOk: number;
  settingsOk: number;
}

/** The extensions `p` replaces that are installed (`have` holds lowercased ids). */
export const replacedInstalled = (p: Pick<ExtensionInfo, 'replaces'>, have: Set<string>): string[] => (p.replaces ?? []).filter((r) => have.has(r.toLowerCase()));

/**
 * Compare a preset with what an app has now. `extensions` null (unreadable) plans no installs.
 * `packages` are the fetched extension packages of the preset: each is installed when missing and
 * updated when the app has an older version (a newer one is left alone); the installed extensions it
 * replaces are retired.
 */
export function planPreset(
  preset: Preset,
  state: { extensions: string[] | null; settings: Record<string, unknown>; extensionVersions?: Record<string, string> | null },
  packages: ExtensionInfo[] = [],
): Plan {
  const have = new Set((state.extensions ?? []).map((e) => e.toLowerCase()));
  const install = state.extensions === null ? [] : preset.extensions.filter((e) => !have.has(e.toLowerCase()));
  const settings: SettingChange[] = [];
  let settingsOk = 0;
  for (const [key, to] of Object.entries(preset.settings)) {
    const from = Object.prototype.hasOwnProperty.call(state.settings, key) ? state.settings[key] : undefined;
    if (from !== undefined && sameJson(from, to)) settingsOk++;
    else settings.push({ key, from, to });
  }
  const vsix: VsixChange[] = [];
  const retire: RetireChange[] = [];
  let vsixOk = 0;
  if (state.extensions !== null) {
    for (const p of packages) {
      for (const id of replacedInstalled(p, have)) retire.push({ id, by: p.id });
      const key = p.id.toLowerCase();
      const installed = state.extensionVersions?.[key];
      // Installed with no readable version: leave it alone rather than reinstall on every run.
      if (!have.has(key)) vsix.push({ pkg: p.pkg, id: p.id, installed: null, latest: p.version, file: p.file });
      else if (installed && compareVersions(p.version, installed) > 0) vsix.push({ pkg: p.pkg, id: p.id, installed, latest: p.version, file: p.file });
      else vsixOk++;
    }
  }
  return {
    install,
    settings,
    vsix,
    retire,
    vsixOk,
    extensionsOk: state.extensions === null ? 0 : preset.extensions.length - install.length,
    settingsOk,
  };
}

export const isEmptyPlan = (p: Plan): boolean => p.install.length === 0 && p.settings.length === 0 && p.vsix.length === 0 && p.retire.length === 0;

/** The settings the plan changes, as the object to write. */
export function settingsToWrite(plan: Plan): Record<string, unknown> {
  return Object.fromEntries(plan.settings.map((s) => [s.key, s.to]));
}

const show = (v: unknown): string => JSON.stringify(v) ?? 'undefined';

/** Human lines for a plan, for diff, apply and --dry-run. */
export function describePlan(plan: Plan, c: Palette): string[] {
  const lines: string[] = [];
  if (plan.install.length) {
    lines.push(c.bold(`Extensions to install (${plan.install.length})`));
    for (const e of plan.install) lines.push(`  ${c.green('+')} ${e}`);
  }
  if (plan.settings.length) {
    lines.push(c.bold(`Settings to change (${plan.settings.length})`));
    for (const s of plan.settings) {
      lines.push(
        s.from === undefined
          ? `  ${c.green('+')} ${s.key}: ${show(s.to)}`
          : `  ${c.yellow('~')} ${s.key}: ${c.dim(show(s.from))} ${c.dim('->')} ${show(s.to)}`,
      );
    }
  }
  if (plan.vsix.length) {
    lines.push(c.bold(`Suite extensions to install or update (${plan.vsix.length})`));
    for (const v of plan.vsix) {
      lines.push(
        v.installed === null
          ? `  ${c.green('+')} ${v.id} ${c.dim(`v${v.latest} (${v.pkg})`)}`
          : `  ${c.yellow('~')} ${v.id} ${c.dim(`v${v.installed} ->`)} v${v.latest}`,
      );
    }
  }
  if (plan.retire.length) {
    lines.push(c.bold(`Replaced extensions to uninstall (${plan.retire.length})`));
    for (const r of plan.retire) lines.push(`  ${c.red('-')} ${r.id} ${c.dim(`(replaced by ${r.by})`)}`);
  }
  const ok = [
    plan.vsixOk ? `${plan.vsixOk} suite extension${plan.vsixOk === 1 ? '' : 's'}` : '',
    plan.extensionsOk ? `${plan.extensionsOk} extension${plan.extensionsOk === 1 ? '' : 's'}` : '',
    plan.settingsOk ? `${plan.settingsOk} setting${plan.settingsOk === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  if (ok.length) lines.push(c.dim(`already in place: ${ok.join(', ')}`));
  return lines;
}

/** A preset.json built from what an app has now, for refreshing a preset package. */
export function capturePreset(
  app: string,
  label: string,
  state: { extensions: string[]; settings: Record<string, unknown> },
  keys: string[],
): { preset: Preset; missing: string[] } {
  const settings: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const k of keys) {
    if (Object.prototype.hasOwnProperty.call(state.settings, k)) settings[k] = state.settings[k];
    else missing.push(k);
  }
  const extensions = [...state.extensions].sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
  return { preset: { app, summary: `Standard ${label} setup`, extensions, settings, packages: [] }, missing };
}
