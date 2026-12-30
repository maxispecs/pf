import fs from 'node:fs';
import path from 'node:path';
import { serve, type ServeOptions } from '../agent/mcp.js';
import { loadRoleContext, selectRoleTools } from '../agent/roles.js';
import { buildContext } from '@pulpfixer/kit/context';
import { loadHostConfig } from '../host/config.js';
import { hostTools } from '../host/tools.js';
import { agentTools } from '../plugins/index.js';
import type { Command } from '@pulpfixer/kit/types';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';

/** `--cwd <dir>`, ignoring placeholders the launching agent did not expand (e.g. `${workspaceFolder}`). */
export function mcpWorkdir(args: string[], fallback: string): string {
  const i = args.findIndex((a) => a === '--cwd' || a.startsWith('--cwd='));
  if (i === -1) return fallback;
  const value = args[i]!.startsWith('--cwd=') ? args[i]!.slice('--cwd='.length) : args[i + 1];
  if (!value || value.includes('${')) return fallback;
  const dir = path.resolve(value);
  return fs.existsSync(dir) ? dir : fallback;
}

export const mcpCommand: Command = {
  name: 'mcp',
  summary: 'Serve pf tools and skills to an agent CLI over MCP (stdio)',
  group: 'Agent',
  usage: 'pf mcp [--cwd <dir>] [--profile <name>] [--role <name>] [--require-elicitation] [--host [--apply]]',
  hidden: true,
  async run(ctx, args) {
    // `pf host fix` serves the host tools; write tools change the host only when it passed --apply.
    if (args.includes('--host')) return serve(ctx, process.stdin, process.stdout, hostTools({ config: loadHostConfig(), apply: args.includes('--apply') }), { auditDir: null });
    const rest = [...args];
    const requireElicitation = takeFlag(rest, '--require-elicitation');
    // This process serves one agent session, so the profile it was started with stands in for PF_PROFILE.
    const profile = takeOption(rest, '--profile');
    if (profile) process.env.PF_PROFILE = profile;
    const roleName = takeOption(rest, '--role');
    const dir = mcpWorkdir(rest, ctx.cwd);
    const served = dir === ctx.cwd ? ctx : buildContext(dir);
    let tools = agentTools(served);
    const serveOpts: ServeOptions = { requireElicitation };
    if (roleName) {
      const role = served.user.agentRoles?.[roleName];
      if (!role) {
        process.stderr.write(`no agent role named "${roleName}".\n`);
        return 2;
      }
      const notes = loadRoleContext(roleName, role.context, served.repo?.root);
      if (!notes.ok) {
        process.stderr.write(`${notes.reason}\n`);
        return 2;
      }
      const selected = selectRoleTools(tools, role, roleName);
      if (!selected.ok) {
        process.stderr.write(`role "${roleName}" lists ${selected.unknown.join(', ')}, which is not a tool\n`);
        return 2;
      }
      tools = selected.tools;
      serveOpts.approval = role.approval;
      if (role.yubikeyAccount) serveOpts.yubikeyAccount = role.yubikeyAccount;
      if (role.skills) serveOpts.skills = role.skills;
    }
    return serve(served, process.stdin, process.stdout, tools, serveOpts);
  },
};
