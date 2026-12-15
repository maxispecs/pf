import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { writeHomeFile } from '@pulpfixer/kit/config';
import type { Context } from '@pulpfixer/kit/context';
import { runCmd } from '@pulpfixer/kit/exec';
import { err } from '@pulpfixer/kit/ui/palette';
import { pick } from '@pulpfixer/kit/ui/picker';
import { confirm } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { interactive } from '@pulpfixer/kit/util';
import { buildLaunch, cursorMcpPath, cursorMcpRegistered, writeCursorMcp } from './adapters.js';
import { agentInfo, installedAgents, resolveAgent, saveAgent, type AgentChoice, type AgentInfo } from './agents.js';
import { buildPersona } from './persona.js';
import { loadRoleContext, roleLaunchPlan, selectRoleTools } from './roles.js';
import { runStreaming } from './stream.js';
import { loadAgentSkills } from './tools.js';
import { agentTools } from '../plugins/index.js';

export interface StartOptions {
  prompt?: string;
  /** `--agent` value. */
  agent?: string;
  /** `--profile` value: the pf profile the agent's tools use. */
  profile?: string;
  /** Role name. `pf agent` resolves `--role`, `PF_AGENT_ROLE` and the default before calling this. */
  role?: string;
  dryRun?: boolean;
  /** Run the task and exit (`claude -p`), so this function returns when the task is done. */
  once?: boolean;
  /** `pf t`: the deployment summary for the persona. Starts the agent in troubleshooting mode. */
  troubleshoot?: { deployment: string[] };
}

function agentError(choice: AgentChoice): string {
  const c = err();
  if (choice.unknown) return `${badgeLabel('error', c)} "${choice.requested}" is not an agent. Use claude, codex or cursor (${termLine('pf agent use', c)}).`;
  if (choice.missing) return `${badgeLabel('error', c)} ${choice.agent!.label} is not on PATH. Install ${choice.agent!.bin}, or choose another with ${termLine('pf agent use', c)}.`;
  return `${badgeLabel('error', c)} no agent CLI found (cursor-agent, claude or codex). Install one, or set it with ${termLine('pf agent use', c)}.`;
}

/** The configured agent, or a picker the first time a terminal has several CLIs installed. Null means cancelled. */
async function resolveForLaunch(ctx: Context, opts: StartOptions): Promise<AgentChoice | null> {
  const explicit = Boolean(opts.agent || process.env.PF_AGENT || ctx.user.agent);
  if (!explicit && !opts.dryRun && interactive()) {
    const installed = installedAgents();
    if (installed.length > 1) {
      const picked = await pick(
        'Which agent should pf use?',
        installed.map((a) => ({ value: a, label: a.label, hint: a.bin })),
      );
      if (!picked) return null;
      if (!saveAgent(picked.id)) process.stderr.write(`${badgeLabel('warning', err())} could not save the choice to ~/.pf/config.json\n`);
      return { agent: picked, source: 'config' };
    }
  }
  return resolveAgent({ flag: opts.agent, env: process.env.PF_AGENT, configured: ctx.user.agent });
}

function writeLaunchFiles(files: { path: string; contents: string }[]): boolean {
  const c = err();
  const home = pfHome();
  for (const f of files) {
    const rel = path.relative(home, f.path);
    const inside = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
    if (inside) {
      if (!writeHomeFile(rel, f.contents)) {
        process.stderr.write(`${badgeLabel('error', c)} could not write ${f.path}\n`);
        return false;
      }
      continue;
    }
    try {
      fs.mkdirSync(path.dirname(f.path), { recursive: true });
      fs.writeFileSync(f.path, f.contents);
    } catch (e) {
      process.stderr.write(`${badgeLabel('error', c)} could not write ${f.path}: ${e instanceof Error ? e.message : String(e)}\n`);
      return false;
    }
  }
  return true;
}

/** Offer to register the pf MCP server with Cursor. `pf agent use cursor` is itself the consent. */
async function ensureCursorMcp(dryRun: boolean): Promise<void> {
  if (cursorMcpRegistered()) return;
  const c = err();
  const file = cursorMcpPath();
  if (dryRun) {
    process.stderr.write(`${c.dim('would add pulpfixer to')} ${file} ${c.dim('(asks first)')}\n`);
    return;
  }
  const yes = interactive() && (await confirm(`Add the pulpfixer tools to ${file}?`, true));
  if (yes && writeCursorMcp(file)) {
    process.stderr.write(`${c.dim('added pulpfixer to')} ${file}\n`);
    return;
  }
  if (yes) process.stderr.write(`${badgeLabel('warning', c)} could not write ${file}\n`);
  process.stderr.write(`${c.dim('Cursor will not see pf tools until you run')} ${termLine('pf agent use cursor', c)}\n`);
}

/** Launch the chosen agent CLI with the pf persona, tools and skills. */
export async function startAgent(ctx: Context, opts: StartOptions = {}): Promise<number> {
  const c = err();
  const choice = await resolveForLaunch(ctx, opts);
  if (!choice) return 130;
  if (!choice.agent || choice.unknown || choice.missing) {
    process.stderr.write(agentError(choice) + '\n');
    return 1;
  }
  if (choice.source === 'detected' && !interactive()) {
    process.stderr.write(`${c.dim(`using ${choice.agent.label} (auto-detected). Choose one with`)} ${termLine('pf agent use', c)}\n`);
  }
  const named = opts.role ? ctx.user.agentRoles?.[opts.role] : undefined;
  if (opts.role && !named) {
    process.stderr.write(`${badgeLabel('error', c)} no agent role named "${opts.role}". Add it with ${termLine(`pf agent role add ${opts.role}`, c)}.\n`);
    return 2;
  }
  const skills = loadAgentSkills(ctx);
  const tools = agentTools(ctx);
  let profile = opts.profile;
  let served = tools;
  if (named && opts.role) {
    const notes = loadRoleContext(opts.role, named.context, ctx.repo?.root);
    const plan = roleLaunchPlan({
      agentId: choice.agent.id,
      roleName: opts.role,
      role: named,
      ...(opts.profile ? { profileFlag: opts.profile } : {}),
      knownTools: tools.map((t) => t.name),
      knownSkills: skills.map((s) => s.name),
      ...(ctx.user.profiles ? { profiles: ctx.user.profiles } : {}),
      contextOk: notes.ok,
      ...(!notes.ok ? { contextReason: notes.reason } : {}),
    });
    if (!plan.ok) {
      process.stderr.write(`${badgeLabel('error', c)} ${plan.reason}\n`);
      return 2;
    }
    profile = plan.profile;
    const selected = selectRoleTools(tools, named, opts.role);
    if (!selected.ok) {
      process.stderr.write(`${badgeLabel('error', c)} role "${opts.role}" lists ${selected.unknown.join(', ')}, which is not a tool\n`);
      return 2;
    }
    served = selected.tools;
  } else if (profile && !ctx.user.profiles?.[profile]) {
    process.stderr.write(`${badgeLabel('error', c)} no profile named "${profile}". Add it with ${termLine(`pf profile add ${profile}`, c)} or list them with ${termLine('pf profile', c)}.\n`);
    return 2;
  }
  if (choice.agent.id === 'cursor') await ensureCursorMcp(Boolean(opts.dryRun));
  const allowedSkills = named?.skills ? skills.filter((s) => named.skills!.includes(s.name)) : skills;
  const persona = buildPersona(ctx, allowedSkills, {
    ...(opts.troubleshoot ? { troubleshoot: opts.troubleshoot } : {}),
    ...(named && opts.role ? { role: { name: opts.role, role: named } } : {}),
  });
  const launch = buildLaunch(choice.agent, {
    persona,
    prompt: opts.prompt ?? '',
    cwd: ctx.workdir,
    tools: served,
    ...(profile ? { profile } : {}),
    ...(opts.role && named ? { role: opts.role } : {}),
    ...(opts.once ? { once: true } : {}),
  });
  if (opts.dryRun) process.stderr.write(`${c.bold('persona')}\n${persona}\n`);
  else if (!writeLaunchFiles(launch.files)) return 1;
  // The persona is the whole system prompt. Echoing the argv prints it as the command line,
  // which is what a dry run is for and what a live session should not flash before the CLI starts.
  if (!opts.dryRun) process.stderr.write(`${c.dim(`starting ${choice.agent.label}${launch.stream ? ', it exits when the task is done' : ''}`)}\n`);
  if (launch.stream && !opts.dryRun) return runStreaming(launch.argv, ctx.workdir, choice.agent.id);
  return runCmd({ argv: launch.argv, cwd: ctx.workdir }, { dryRun: opts.dryRun, quiet: true, base: ctx.workdir });
}

/** The agent to save. `code` is the exit status when no agent was chosen. */
export async function chooseSavedAgent(name: string | undefined): Promise<{ agent: AgentInfo | null; code: number }> {
  const c = err();
  if (name) {
    const info = agentInfo(name);
    if (!info) {
      process.stderr.write(`${badgeLabel('error', c)} "${name}" is not an agent. Use claude, codex or cursor.\n`);
      return { agent: null, code: 2 };
    }
    return { agent: info, code: 0 };
  }
  const installed = installedAgents();
  if (installed.length === 0) {
    process.stderr.write(`${badgeLabel('error', c)} no agent CLI found (cursor-agent, claude or codex).\n`);
    return { agent: null, code: 1 };
  }
  if (!interactive()) {
    process.stderr.write(`Installed agents: ${installed.map((a) => a.id).join(', ')}\nPass one to ${termLine('pf agent use <id>', c)}.\n`);
    return { agent: null, code: 2 };
  }
  const picked = await pick(
    'Which agent should pf use?',
    installed.map((a) => ({ value: a, label: a.label, hint: a.bin })),
  );
  return picked ? { agent: picked, code: 0 } : { agent: null, code: 130 };
}
