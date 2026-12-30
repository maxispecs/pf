import type { AgentRole, RoleApproval } from '@pulpfixer/kit/config';
import { contextPathProblem, ROLE_APPROVALS, ROLE_SKILL_NAME, ROLE_TOOL_NAME, roleVarProblem, SHORT_NAME, yubikeyAccountProblem } from '@pulpfixer/kit/config';
import type { Context } from '@pulpfixer/kit/context';
import { removeAgentRole, saveAgentRole, setDefaultAgentRole } from '@pulpfixer/kit/roles';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badgeLabel, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag, takeOption } from '@pulpfixer/kit/util';
import { loadRoleContext } from '../agent/roles.js';
import { agentTools } from '../plugins/index.js';

const USAGE = 'pf agent role [list | show [name] | use <name> | use --unset | add <name> [--summary text] [--profile name] [--tools a,b] [--skill name] [--context path] [--var key=value] [--approval dialog|terminal|yubikey] [--yubikey-account name] | remove <name>] [--dry-run]';

function fail(message: string, code = 2): number {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  return code;
}

function takeAll(args: string[], name: string): string[] {
  const out: string[] = [];
  for (;;) {
    const value = takeOption(args, name);
    if (value === undefined) break;
    out.push(value);
  }
  return out;
}

function csv(values: string[]): string[] {
  return values.flatMap((v) => v.split(',')).map((s) => s.trim()).filter(Boolean);
}

function listRoles(ctx: Context): number {
  const c = out();
  const roles = Object.entries(ctx.user.agentRoles ?? {});
  if (roles.length === 0) {
    process.stdout.write(`${c.dim('No agent roles yet.')}\n`);
    process.stderr.write(`${err().dim('Add one:')} ${termLine('pf agent role add <name> --summary "..." --tools pf_aws_profile,pf_aws_describe', err())}\n`);
    return 0;
  }
  const rows = roles.map(([name, role]) => [
    name === ctx.user.defaultAgentRole ? `${name} (default)` : name,
    role.approval,
    role.profile ?? c.dim('-'),
    String(role.tools.length),
  ]);
  process.stdout.write(table(['role', 'approval', 'profile', 'tools'], rows, c) + '\n');
  return 0;
}

function showRole(ctx: Context, name: string | undefined): number {
  const roles = ctx.user.agentRoles ?? {};
  const picked = name ?? ctx.user.defaultAgentRole;
  if (!picked) return fail(`say which role: ${termLine('pf agent role show <name>', err())}`);
  const role = roles[picked];
  if (!role) return fail(`no agent role named "${picked}"`);
  const c = out();
  const lines = [
    `role          ${picked}${picked === ctx.user.defaultAgentRole ? ' (default)' : ''}`,
    `summary       ${role.summary}`,
    `approval      ${role.approval}`,
    ...(role.approval === 'yubikey' ? [`yubikey       ${role.yubikeyAccount ?? c.dim('missing')}`] : []),
    `profile       ${role.profile ?? c.dim('none')}`,
    `tools         ${role.tools.join(', ')}`,
    `skills        ${role.skills ? role.skills.join(', ') || c.dim('none') : c.dim('all')}`,
    `context       ${role.context?.join(', ') || c.dim('none')}`,
  ];
  const vars = Object.entries(role.vars ?? {});
  if (vars.length) lines.push(`variables     ${vars.map(([k, v]) => `${k}=${v}`).join(', ')}`);
  process.stdout.write(lines.join('\n') + '\n');
  return 0;
}

function useRole(ctx: Context, args: string[], dryRun: boolean): number {
  const unset = takeFlag(args, '--unset');
  const name = args[0];
  if (unset) {
    if (name) return fail('--unset clears the default, so it takes no name');
    if (dryRun) {
      process.stderr.write(`${err().dim('would clear the default agent role')}\n`);
      return 0;
    }
    if (!setDefaultAgentRole(null)) return fail('could not write ~/.pf/config.json', 1);
    process.stderr.write(`${err().green('✓')} pf agent will not use a role unless you pass ${termLine('--role', err())}\n`);
    return 0;
  }
  if (!name) return fail(`say which role: ${termLine('pf agent role use <name>', err())}`);
  if (!ctx.user.agentRoles?.[name]) return fail(`no agent role named "${name}". Add it with ${termLine(`pf agent role add ${name}`, err())}`);
  if (dryRun) {
    process.stderr.write(`${err().dim('would make')} ${name} ${err().dim('the default agent role')}\n`);
    return 0;
  }
  if (!setDefaultAgentRole(name)) return fail('could not write ~/.pf/config.json', 1);
  process.stderr.write(`${err().green('✓')} ${name} is the default agent role\n`);
  return 0;
}

function dropRole(ctx: Context, name: string | undefined, dryRun: boolean): number {
  if (!name) return fail(`say which role: ${termLine('pf agent role remove <name>', err())}`);
  if (!ctx.user.agentRoles?.[name]) return fail(`no agent role named "${name}"`);
  if (dryRun) {
    process.stderr.write(`${err().dim('would remove agent role')} ${name}\n`);
    return 0;
  }
  if (!removeAgentRole(name)) return fail('could not write ~/.pf/config.json', 1);
  process.stderr.write(`${err().green('✓')} removed agent role ${name}\n`);
  return 0;
}

function addRole(ctx: Context, args: string[], dryRun: boolean): number {
  const summary = takeOption(args, '--summary');
  const profile = takeOption(args, '--profile');
  const approvalText = takeOption(args, '--approval');
  const account = takeOption(args, '--yubikey-account');
  const tools = csv([...takeAll(args, '--tools'), ...takeAll(args, '--tool')]);
  const skills = csv([...takeAll(args, '--skill'), ...takeAll(args, '--skills')]);
  const context = [...takeAll(args, '--context'), ...takeAll(args, '--contexts')];
  const varSpecs = takeAll(args, '--var');
  const name = args[0];
  if (!name) return fail(`give a name: ${termLine(USAGE, err())}`);
  if (!SHORT_NAME.test(name)) return fail(`"${name}" is not a role name (a letter, then letters, digits or -)`);
  if (args.length > 1) return fail(`unexpected argument "${args[1]}"`);
  const current = ctx.user.agentRoles?.[name];

  let approval: RoleApproval = current?.approval ?? 'dialog';
  if (approvalText !== undefined) {
    if (!(ROLE_APPROVALS as readonly string[]).includes(approvalText)) return fail(`--approval takes ${ROLE_APPROVALS.join(', ')}`);
    approval = approvalText as RoleApproval;
  }

  const nextTools = tools.length ? [...new Set(tools)] : current?.tools;
  if (!nextTools?.length) return fail('a role needs tools: --tools pf_aws_profile,pf_aws_describe');
  for (const tool of nextTools) {
    if (!ROLE_TOOL_NAME.test(tool)) return fail(`"${tool}" is not a tool name`);
  }
  const known = new Set(agentTools(ctx).map((t) => t.name));
  known.add('pf_role');
  const unknown = nextTools.filter((t) => !known.has(t));
  if (unknown.length) return fail(`${unknown.join(', ')} is not a tool this pf serves`);

  const nextSummary = summary?.trim() || current?.summary;
  if (!nextSummary) return fail('a role needs a summary: --summary "..."');
  if (nextSummary.length > 200 || /[\r\n\u0000-\u001f\u007f]/.test(nextSummary)) return fail('the summary must be one line of at most 200 characters');

  let nextProfile = current?.profile;
  if (profile !== undefined) {
    if (!profile) nextProfile = undefined;
    else if (!ctx.user.profiles?.[profile]) return fail(`no profile named "${profile}". Add it with ${termLine(`pf profile add ${profile}`, err())}`);
    else nextProfile = profile;
  }

  let nextSkills = current?.skills;
  if (skills.length) {
    for (const skill of skills) {
      if (!ROLE_SKILL_NAME.test(skill)) return fail(`"${skill}" is not a skill name`);
    }
    nextSkills = [...new Set(skills)];
  }

  let nextContext = current?.context;
  if (context.length) {
    for (const spec of context) {
      const problem = contextPathProblem(spec);
      if (problem) return fail(problem);
    }
    const notes = loadRoleContext(name, context, ctx.repo?.root);
    if (!notes.ok) return fail(notes.reason);
    nextContext = [...new Set(context)];
  }

  const nextVars: Record<string, string> = { ...(current?.vars ?? {}) };
  for (const spec of varSpecs) {
    const eq = spec.indexOf('=');
    if (eq <= 0) return fail(`--var takes key=value, not "${spec}"`);
    const key = spec.slice(0, eq).trim();
    const value = spec.slice(eq + 1);
    if (!value) {
      delete nextVars[key];
      continue;
    }
    const problem = roleVarProblem(key, value);
    if (problem) return fail(problem);
    nextVars[key] = value;
  }

  let yubikeyAccount = approval === 'yubikey' ? current?.yubikeyAccount : undefined;
  if (account !== undefined) {
    if (approval !== 'yubikey') return fail('--yubikey-account is only used with --approval yubikey');
    const problem = yubikeyAccountProblem(account);
    if (problem) return fail(problem);
    yubikeyAccount = account.trim();
  }
  if (approval === 'yubikey' && !yubikeyAccount) return fail('a YubiKey approval needs --yubikey-account <oath account>');

  const role: AgentRole = {
    summary: nextSummary,
    ...(nextProfile ? { profile: nextProfile } : {}),
    tools: nextTools,
    ...(nextSkills ? { skills: nextSkills } : {}),
    ...(Object.keys(nextVars).length ? { vars: nextVars } : {}),
    ...(nextContext?.length ? { context: nextContext } : {}),
    approval,
    ...(yubikeyAccount ? { yubikeyAccount } : {}),
  };
  if (dryRun) {
    process.stderr.write(`${err().dim(`would save agent role ${name}:`)}\n${JSON.stringify(role, null, 2)}\n`);
    return 0;
  }
  if (!saveAgentRole(name, role)) return fail('could not write ~/.pf/config.json', 1);
  process.stderr.write(`${err().green('✓')} saved agent role ${name}\n`);
  process.stderr.write(`${err().dim('Start it with')} ${termLine(`pf agent --role ${name}`, err())}\n`);
  if (approval === 'terminal') {
    process.stderr.write(`${err().dim('Approval waits in another terminal:')} ${termLine('pf approve', err())} ${err().dim('(a same-user process can write that file; this is a second step, not a hardware factor)')}\n`);
  }
  if (approval === 'yubikey') {
    process.stderr.write(`${err().dim('Approval waits for')} ${termLine('pf approve', err())} ${err().dim('and a YubiKey touch. The code stays in that command. An account that does not require a touch can be read by anything you run.')}\n`);
  }
  return 0;
}

/** `pf agent role`. The default role applies to `pf agent` only, not to `pf t`. */
export function runAgentRole(ctx: Context, args: string[]): number {
  const rest = [...args];
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const sub = rest.shift() ?? 'list';
  switch (sub) {
    case 'list':
    case 'ls':
      return listRoles(ctx);
    case 'show':
      return showRole(ctx, rest[0]);
    case 'use':
      return useRole(ctx, rest, dryRun);
    case 'add':
    case 'set':
      return addRole(ctx, rest, dryRun);
    case 'remove':
    case 'rm':
      return dropRole(ctx, rest[0], dryRun);
    default:
      return fail(`unknown subcommand "${sub}". ${termLine(USAGE, err())}`);
  }
}
