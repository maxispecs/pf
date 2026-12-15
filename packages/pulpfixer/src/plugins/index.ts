import type { Tool } from '@pulpfixer/kit/agent-tool';
import type { Command, Entry } from '@pulpfixer/kit/types';
import type { Context } from '@pulpfixer/kit/context';
import { awsPlugin } from '@pulpfixer/plugin-aws';
import { chromePlugin } from '@pulpfixer/plugin-chrome';
import { criPlugin } from '@pulpfixer/plugin-cri';
import { csvPlugin } from '@pulpfixer/plugin-csv';
import { dbPlugin } from '@pulpfixer/plugin-db';
import { excelPlugin } from '@pulpfixer/plugin-excel';
import { ioPlugin } from '@pulpfixer/plugin-io';
import { jsonPlugin } from '@pulpfixer/plugin-json';
import { mountPlugin } from '@pulpfixer/plugin-mount';
import { mxstudioPlugin } from '@pulpfixer/plugin-mxstudio';
import { pdfPlugin } from '@pulpfixer/plugin-pdf';
import { s3Plugin } from '@pulpfixer/plugin-s3';
import { systemPlugin } from '@pulpfixer/plugin-system';
import { yubikeyPlugin } from '@pulpfixer/plugin-yubikey';
import type { Plugin } from '@pulpfixer/kit/plugin';
import { TOOLS } from '../agent/tools.js';
import { loadedPlugins } from './loader.js';
import { ownPlugin } from './own.js';

/** Plugins that ship inside pf. A new one is one import and one line here. */
export const BUILTIN_PLUGINS: Plugin[] = [awsPlugin, criPlugin, yubikeyPlugin, systemPlugin, chromePlugin, dbPlugin, ioPlugin, csvPlugin, jsonPlugin, pdfPlugin, excelPlugin, s3Plugin, mountPlugin, mxstudioPlugin];

/**
 * Built-in plugins, then the ones installed from the registry. The checkout's own pipe or query
 * package, when pf is running inside it, replaces a plugin of the same name.
 */
export function activePlugins(): Plugin[] {
  const list = [...BUILTIN_PLUGINS, ...loadedPlugins().map((l) => l.plugin)];
  const own = ownPlugin();
  if (!own) return list;
  return [...list.filter((p) => p.name !== own.plugin.name), own.plugin];
}

export function pluginCommands(): Command[] {
  return activePlugins().flatMap((p) => p.commands);
}

export function pluginEntries(ctx: Context): Entry[] {
  const own = ownPlugin();
  return activePlugins().flatMap((p) => {
    // In its own repo the per-pipe entries replace the single "list them" entry, so it is not shown twice.
    if (own && p === own.plugin && typeof p.own === 'function') return [];
    try {
      return p.entries?.(ctx) ?? [];
    } catch {
      return []; // a broken plugin must not take the menu down
    }
  });
}

export function pluginTools(ctx: Context): Tool[] {
  return activePlugins().flatMap((p) => {
    try {
      return p.tools?.(ctx) ?? [];
    } catch {
      return [];
    }
  });
}

/** Every tool `pf mcp` serves for a repo: the built-in ones, then plugin tools that do not reuse a name. */
export function agentTools(ctx: Context): Tool[] {
  const seen = new Set<string>();
  return [...TOOLS, ...pluginTools(ctx)].filter((t) => !seen.has(t.name) && !!seen.add(t.name));
}
