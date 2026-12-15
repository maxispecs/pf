import os from 'node:os';
import { writeCursorMcp } from '../agent/adapters.js';
import { saveAgent } from '../agent/agents.js';
import { resolveAgentRole } from '@pulpfixer/kit/roles';
import { runAgentRole } from './agent-role.js';
import { chooseSavedAgent, startAgent } from '../agent/launch.js';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table, termLine } from '@pulpfixer/kit/ui/text';
import { splitDashes, takeFlag, takeOption, which } from '@pulpfixer/kit/util';
import type { Command } from '@pulpfixer/kit/types';
import { formatTokens, groupUsage, parseSince, readUsage, sumUsage, totalTokens, usageFile, type UsageBy } from '../agent/usage.js';

export const agentCommand: Command = {
  name: 'agent',
  summary: 'Open the coding agent (Claude Code, Codex or Cursor)',
  group: 'Agent',
  usage: 'pf agent [prompt...] [--agent claude|codex|cursor] [--profile <name>] [--role <name>] [--dry-run] | pf agent role [...] | pf agent usage [--since 7d] [--by agent|model|repo|day] [--json]',
  async run(ctx, args) {
    const [before, after] = splitDashes([...args]);
    if (before[0] === 'usage') return showUsage(before.slice(1));
    if (before[0] === 'role') return runAgentRole(ctx, before.slice(1));
    const dryRun = takeFlag(before, '--dry-run', '-n');
    if (before[0] === 'use') return useAgent(before.slice(1), dryRun);
    const agent = takeOption(before, '--agent');
    const profile = takeOption(before, '--profile');
    const roleFlag = takeOption(before, '--role');
    if (before.includes('--role')) {
      process.stderr.write(`${badgeLabel('error', err())} pass a role name: ${termLine('pf agent --role <name>', err())}\n`);
      return 2;
    }
    const resolved = resolveAgentRole(ctx.user, { flag: roleFlag, env: process.env.PF_AGENT_ROLE });
    if (resolved && !resolved.role) {
      process.stderr.write(`${badgeLabel('error', err())} no agent role named "${resolved.name}". Add it with ${termLine(`pf agent role add ${resolved.name}`, err())}.\n`);
      return 2;
    }
    const prompt = [...before, ...after].join(' ').trim();
    return startAgent(ctx, { prompt, ...(agent !== undefined ? { agent } : {}), ...(profile ? { profile } : {}), ...(resolved ? { role: resolved.name } : {}), dryRun });
  },
};

const USAGE_BY: UsageBy[] = ['agent', 'model', 'repo', 'day'];

/** `pf agent usage`: tokens spent by the agent runs pf could count (see `agent/usage.ts`). */
function showUsage(args: string[]): number {
  const c = err();
  const json = takeFlag(args, '--json');
  const sinceText = takeOption(args, '--since');
  const byText = takeOption(args, '--by') ?? 'agent';
  const since = sinceText === undefined ? null : parseSince(sinceText);
  if (sinceText !== undefined && since === null) {
    process.stderr.write(`${badgeLabel('error', c)} "${sinceText}" is not a period. Use 24h, 7d, 2w, 3m or a date like 2026-12-01.\n`);
    return 2;
  }
  if (!USAGE_BY.includes(byText as UsageBy)) {
    process.stderr.write(`${badgeLabel('error', c)} --by takes ${USAGE_BY.join(', ')}.\n`);
    return 2;
  }
  if (args.length > 0) {
    process.stderr.write(`${badgeLabel('error', c)} unexpected argument "${args[0]}". Usage: pf agent usage [--since 7d] [--by agent|model|repo|day] [--json]\n`);
    return 2;
  }
  const by = byText as UsageBy;
  const records = readUsage().filter((r) => since === null || Date.parse(r.at) >= since);
  const groups = groupUsage(records, by);
  const total = sumUsage(records);
  if (json) {
    process.stdout.write(`${JSON.stringify({ schema: 1, by, ...(sinceText ? { since: new Date(since!).toISOString() } : {}), total: { runs: total.runs, ...pickCounts(total), total_tokens: totalTokens(total), cost_usd: total.costUsd }, groups: groups.map((g) => ({ key: g.key, runs: g.runs, ...pickCounts(g), total_tokens: totalTokens(g), cost_usd: g.costUsd })) }, null, 2)}\n`);
    return 0;
  }
  const o = out();
  if (records.length === 0) {
    process.stdout.write(`${o.dim(`No counted agent runs${sinceText ? ` since ${sinceText}` : ''} (log: ${usageFile()}).`)}\n`);
    process.stdout.write(`${o.dim('Only tasks that exit on their own are counted, such as pf rp --deploy; an interactive session reports no tokens to pf.')}\n`);
    return 0;
  }
  const home = os.homedir();
  const label = (g: { key: string }) => (by === 'repo' && (g.key === home || g.key.startsWith(`${home}/`)) ? `~${g.key.slice(home.length)}` : g.key);
  const row = (name: string, g: ReturnType<typeof sumUsage>) => [name, String(g.runs), formatTokens(g.input), formatTokens(g.output), formatTokens(g.cacheRead + g.cacheWrite), formatTokens(totalTokens(g)), g.costUsd > 0 ? `$${g.costUsd.toFixed(2)}` : '-'];
  process.stdout.write(`${table([by, 'runs', 'input', 'output', 'cached', 'total', 'cost'], [...groups.map((g) => row(label(g), g)), row(o.bold('all'), total)], o)}\n`);
  return 0;
}

const pickCounts = (u: { input: number; output: number; cacheRead: number; cacheWrite: number }) => ({ input: u.input, output: u.output, cache_read: u.cacheRead, cache_write: u.cacheWrite });

/** `pf agent use [id]` sets the default agent. Choosing cursor also registers the pf MCP server. */
async function useAgent(args: string[], dryRun: boolean): Promise<number> {
  const c = err();
  const chosen = await chooseSavedAgent(args[0]);
  const info = chosen.agent;
  if (!info) return chosen.code;
  if (!which(info.bin)) {
    process.stderr.write(`${badgeLabel('error', c)} ${info.label} (${info.bin}) is not on PATH.\n`);
    return 1;
  }
  if (dryRun) {
    process.stderr.write(`${c.dim('would set the agent to')} ${info.label}\n`);
    if (info.id === 'cursor') process.stderr.write(`${c.dim('would add the pulpfixer MCP server to ~/.cursor/mcp.json')}\n`);
    return 0;
  }
  if (!saveAgent(info.id)) {
    process.stderr.write(`${badgeLabel('error', c)} could not write ~/.pf/config.json\n`);
    return 1;
  }
  process.stderr.write(`${c.dim('pf agent will use')} ${termLine(info.label, c)}\n`);
  if (info.id === 'cursor') {
    if (writeCursorMcp()) process.stderr.write(`${c.dim('added pulpfixer to')} ~/.cursor/mcp.json\n`);
    else process.stderr.write(`${badgeLabel('warning', c)} the agent is saved, but ~/.cursor/mcp.json could not be written\n`);
  }
  return 0;
}
