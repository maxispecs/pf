import { userConfigPath, writeHomeFile, type AgentRole, type UserConfig } from './config.js';
import { readJson } from './util.js';

/**
 * Agent roles live next to project profiles in `~/.pf/config.json`, and they are not profiles.
 * A profile is an AWS account and its limits. A role is which tools, variables and notes one
 * agent session gets, and how that session asks the user to approve a change.
 */

export type AgentRoleSource = 'flag' | 'env' | 'default';

export interface ResolvedAgentRole {
  name: string;
  source: AgentRoleSource;
  /** Null when no role of that name is configured. */
  role: AgentRole | null;
}

type Obj = Record<string, unknown>;

function writeConfig(update: (config: Obj) => Obj): boolean {
  const config = readJson<Obj>(userConfigPath()) ?? {};
  return writeHomeFile('config.json', JSON.stringify(update(config), null, 2) + '\n');
}

const rolesOf = (config: Obj): Obj => (config.agentRoles && typeof config.agentRoles === 'object' && !Array.isArray(config.agentRoles) ? (config.agentRoles as Obj) : {});

/**
 * Which role `pf agent` uses: `--role`, then `PF_AGENT_ROLE`, then `defaultAgentRole`.
 * Null when none is named. Other commands (such as `pf t`) do not call this.
 */
export function resolveAgentRole(user: UserConfig, opts: { flag?: string | undefined; env?: string | undefined } = {}): ResolvedAgentRole | null {
  const env = 'env' in opts ? opts.env : process.env.PF_AGENT_ROLE;
  const pick = (name: string | undefined, source: AgentRoleSource): ResolvedAgentRole | null => {
    const n = name?.trim();
    if (!n) return null;
    return { name: n, source, role: user.agentRoles?.[n] ?? null };
  };
  return pick(opts.flag, 'flag') ?? pick(env, 'env') ?? pick(user.defaultAgentRole, 'default');
}

/** Add or replace a role. False when the pf home is read-only. */
export function saveAgentRole(name: string, role: AgentRole): boolean {
  return writeConfig((config) => ({ ...config, agentRoles: { ...rolesOf(config), [name]: role } }));
}

/** Remove a role, and the default when it pointed at it. */
export function removeAgentRole(name: string): boolean {
  return writeConfig((config) => {
    const { [name]: _gone, ...agentRoles } = rolesOf(config);
    const next: Obj = { ...config, agentRoles };
    if (next.defaultAgentRole === name) delete next.defaultAgentRole;
    return next;
  });
}

/** Name the role `pf agent` uses when none is passed. Null clears it. */
export function setDefaultAgentRole(name: string | null): boolean {
  return writeConfig((config) => {
    const next: Obj = { ...config };
    if (name) next.defaultAgentRole = name;
    else delete next.defaultAgentRole;
    return next;
  });
}
