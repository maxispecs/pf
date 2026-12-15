import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AgentRole, RoleApproval } from '@pulpfixer/kit/config';
import { pfHome } from '@pulpfixer/kit/constants';
import { objectSchema, type Tool } from '@pulpfixer/kit/agent-tool';
import { findSkill, loadAgentSkills, skillText } from './tools.js';

/** One context file, and every file of a role together. */
export const CONTEXT_FILE_MAX = 64 * 1024;
export const CONTEXT_TOTAL_MAX = 256 * 1024;

export interface RoleContextFile {
  /** The path as the role stored it. */
  label: string;
  text: string;
}

/** Directory of machine-local notes for one role: `~/.pf/agent/roles/<name>/`. */
export function roleContextDir(name: string): string {
  return path.join(pfHome(), 'agent', 'roles', name);
}

function contained(root: string, file: string): boolean {
  const base = path.resolve(root);
  const target = path.resolve(file);
  return target === base || target.startsWith(base + path.sep);
}

/**
 * Resolve one context path. A relative path stays inside the repo. Anything else must be a
 * regular file under this role's directory. A symlink is followed and must still land inside.
 */
export function resolveContextFile(roleName: string, spec: string, repoRoot: string | undefined): { ok: true; file: string } | { ok: false; reason: string } {
  const raw = spec.trim();
  const ext = path.extname(raw);
  if (!/^\.(md|txt)$/i.test(ext)) return { ok: false, reason: `context file "${spec}" must be .md or .txt` };
  const local = roleContextDir(roleName);
  const tilde = raw.startsWith('~/') || raw.startsWith('~\\');
  const absolute = path.isAbsolute(raw) || tilde;
  const abs = tilde ? path.join(os.homedir(), raw.slice(2)) : absolute ? raw : repoRoot ? path.resolve(repoRoot, raw) : '';
  if (!abs) return { ok: false, reason: `context file "${spec}" is relative; run pf agent inside the repo, or put the file in ${local}` };
  const root = absolute ? local : repoRoot!;
  let realRoot: string;
  let realFile: string;
  try {
    realRoot = fs.realpathSync(root);
    realFile = fs.realpathSync(abs);
  } catch {
    return { ok: false, reason: `context file "${spec}" was not found` };
  }
  if (!contained(realRoot, realFile)) {
    return { ok: false, reason: absolute ? `context file "${spec}" is outside ${local}` : `context file "${spec}" is outside the repo` };
  }
  let st: fs.Stats;
  try {
    st = fs.statSync(realFile);
  } catch {
    return { ok: false, reason: `context file "${spec}" was not found` };
  }
  if (!st.isFile()) return { ok: false, reason: `context file "${spec}" is not a file` };
  if (st.size > CONTEXT_FILE_MAX) return { ok: false, reason: `context file "${spec}" is larger than ${CONTEXT_FILE_MAX} bytes` };
  return { ok: true, file: realFile };
}

/** Read every context file a role names. The text is the notes, not a general file listing. */
export function loadRoleContext(roleName: string, paths: string[] | undefined, repoRoot: string | undefined): { ok: true; files: RoleContextFile[] } | { ok: false; reason: string } {
  const files: RoleContextFile[] = [];
  let total = 0;
  for (const spec of paths ?? []) {
    const found = resolveContextFile(roleName, spec, repoRoot);
    if (!found.ok) return found;
    let text: string;
    try {
      text = fs.readFileSync(found.file, 'utf8');
    } catch {
      return { ok: false, reason: `context file "${spec}" could not be read` };
    }
    if (text.includes('\0')) return { ok: false, reason: `context file "${spec}" is not text` };
    total += Buffer.byteLength(text);
    if (total > CONTEXT_TOTAL_MAX) return { ok: false, reason: `the role's context files are larger than ${CONTEXT_TOTAL_MAX} bytes together` };
    files.push({ label: spec, text });
  }
  return { ok: true, files };
}

/** The persona's opening for a role. Variables are included. The YubiKey account is not. */
export function rolePersona(name: string, role: AgentRole): string {
  const lines = [`You are working as the agent role "${name}": ${role.summary}`];
  if (role.profile) lines.push(`This role uses pf profile ${role.profile}.`);
  const vars = Object.entries(role.vars ?? {});
  if (vars.length) {
    lines.push('Variables:');
    for (const [key, value] of vars) lines.push(`- ${key} = ${value}`);
  }
  lines.push('Call pf_role before guessing how this system is set up. It returns the descriptions this role carries.');
  if (role.approval !== 'dialog') {
    lines.push('When a tool is waiting for approval, tell the user to run pf approve in another terminal. Do not try to approve it yourself.');
  }
  return lines.join('\n');
}

/** The AWS rule in the persona, so a role that waits outside the agent does not tell the model to look for a dialog. */
export function awsApprovalRule(approval: RoleApproval | undefined): string {
  const where = approval && approval !== 'dialog' ? 'the user approves it by running pf approve in another terminal' : 'the user approves it in a dialog';
  return `- For AWS troubleshooting use the pf_aws_* tools, never the aws CLI in a shell and never ask for credentials. Call pf_aws_profile first, then pf_aws_request_access with the fewest scopes the task needs and a clear reason; ${where}. Then read with pf_aws_whoami and pf_aws_describe. If the user declines, do not ask again unless they tell you to.`;
}

function roleTool(name: string, role: AgentRole): Tool {
  return {
    name: 'pf_role',
    description: 'This session\'s role: its summary, variables, pf profile name and the notes on how things are set up. Call this before guessing. It does not read any other file.',
    inputSchema: objectSchema(),
    readOnly: true,
    async run(ctx) {
      const lines = [`Role ${name}: ${role.summary}`];
      if (role.profile) lines.push(`pf profile: ${role.profile}`);
      const vars = Object.entries(role.vars ?? {});
      if (vars.length) {
        lines.push('Variables:');
        for (const [key, value] of vars) lines.push(`- ${key} = ${value}`);
      }
      if (role.approval !== 'dialog') lines.push('Approvals wait for pf approve in another terminal.');
      const notes = loadRoleContext(name, role.context, ctx.repo?.root);
      if (!notes.ok) return { ok: false, text: notes.reason };
      if (notes.files.length) {
        lines.push('', 'Setup:');
        for (const file of notes.files) lines.push('', `# ${file.label}`, file.text.trimEnd());
      }
      return { ok: true, text: lines.join('\n') };
    },
  };
}

function limitSkills(tools: Tool[], allow: string[]): Tool[] {
  const ok = new Set(allow);
  return tools.map((t) => {
    if (t.name === 'pf_skills') {
      return {
        ...t,
        async run(ctx) {
          const skills = loadAgentSkills(ctx).filter((s) => ok.has(s.name));
          if (!skills.length) return { ok: true, text: 'No skills found.' };
          return { ok: true, text: skills.map((s) => `- ${s.name} [${s.source}]: ${s.description}`).join('\n') };
        },
      };
    }
    if (t.name === 'pf_skill') {
      return {
        ...t,
        async run(ctx, input) {
          const asked = typeof input.name === 'string' ? input.name.trim().replace(/^\//, '') : '';
          if (!asked) return { ok: false, text: 'name is required' };
          if (!ok.has(asked)) return { ok: false, text: `The role does not include the skill "${asked}".` };
          const skill = findSkill(ctx, asked);
          if (!skill) return { ok: false, text: `No skill named "${asked}". Call pf_skills for the list.` };
          return { ok: true, text: skillText(skill) };
        },
      };
    }
    return t;
  });
}

/**
 * The tools one role serves: `pf_role`, then the allowlist. An unknown name (other than `pf_role`)
 * is an error, so a typo does not start a session missing a tool.
 */
export function selectRoleTools(all: Tool[], role: AgentRole, name: string): { ok: true; tools: Tool[] } | { ok: false; unknown: string[] } {
  const known = new Set(all.map((t) => t.name));
  const unknown = role.tools.filter((n) => n !== 'pf_role' && !known.has(n));
  if (unknown.length) return { ok: false, unknown };
  const allow = new Set(role.tools);
  const picked = all.filter((t) => allow.has(t.name) && t.name !== 'pf_role');
  const tools = [roleTool(name, role), ...picked];
  return { ok: true, tools: role.skills ? limitSkills(tools, role.skills) : tools };
}

export interface RolePlanInput {
  /** Agent CLI id (`claude`, `codex`, `cursor`). */
  agentId: string;
  roleName: string;
  role: AgentRole;
  /** `--profile`, when the user passed one. */
  profileFlag?: string;
  knownTools: string[];
  knownSkills: string[];
  /** Profile names configured on this machine. */
  profiles?: Record<string, unknown>;
  contextOk: boolean;
  contextReason?: string;
}

/**
 * Whether this launch may start. Cursor is refused: its MCP server is shared by every window,
 * so a role could not limit that one session.
 */
export function roleLaunchPlan(input: RolePlanInput): { ok: true; profile?: string } | { ok: false; reason: string } {
  if (input.agentId === 'cursor') {
    return { ok: false, reason: `A role limits the tools for one session, and Cursor uses one MCP server for every window. Start this role with Claude or Codex: pf agent --role ${input.roleName} --agent claude` };
  }
  const known = new Set(input.knownTools);
  const unknown = input.role.tools.filter((n) => n !== 'pf_role' && !known.has(n));
  if (unknown.length) return { ok: false, reason: `role "${input.roleName}" lists ${unknown.join(', ')}, which is not a tool` };
  if (!input.contextOk) return { ok: false, reason: input.contextReason ?? 'a context file could not be read' };
  if (input.role.skills) {
    const have = new Set(input.knownSkills);
    const missing = input.role.skills.filter((s) => !have.has(s));
    if (missing.length) return { ok: false, reason: `role "${input.roleName}" lists skill ${missing.join(', ')}, which is not available here` };
  }
  const named = input.role.profile;
  if (input.profileFlag && named && input.profileFlag !== named) {
    return { ok: false, reason: `role "${input.roleName}" uses profile ${named}, and --profile ${input.profileFlag} names another` };
  }
  const profile = input.profileFlag ?? named;
  if (profile && !input.profiles?.[profile]) return { ok: false, reason: `no profile named "${profile}"` };
  return { ok: true, ...(profile ? { profile } : {}) };
}
