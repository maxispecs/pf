import fs from 'node:fs';
import path from 'node:path';
import { pfHome } from './constants.js';
import { exists, readJson, readText } from './util.js';

export interface CustomCommand {
  run: string;
  description?: string;
  group?: string;
  /** Relative to the repo root. */
  cwd?: string;
  /** The command takes a message as its last argument (a deploy that commits): `pf d "text"` passes it on. */
  message?: boolean;
  /** Codicon name for the action's button (`rocket`), see `pf actions`. */
  icon?: string;
  /** Show the command as a button on the Repo Identity card. Custom commands are not featured unless they say so. */
  featured?: boolean;
  /** Conditions that must all hold for the button to show (see `ACTION_CONDITIONS`); `[]` means always. */
  when?: string[];
  /**
   * Parent icon this command's button sits under (`services`). Featured actions that share a menu are one button
   * that opens a menu of them. A short name (`SHORT_NAME`).
   */
  menu?: string;
}

/** How many toolsets may sit inside each other: a toolset in a toolset in a toolset. */
export const MAX_TOOLSET_DEPTH = 3;

/**
 * A toolset: a `commands` entry of `pulpfixer.json` that holds tools instead of a `run`. `pf <set>` opens its
 * submenu and `pf <set> <tool> [args]` runs one tool. Tools may be toolsets again (up to `MAX_TOOLSET_DEPTH`).
 */
export interface Toolset {
  description?: string;
  group?: string;
  /** Codicon name. */
  icon?: string;
  featured?: boolean;
  when?: string[];
  menu?: string;
  commands: Record<string, CustomCommand>;
  toolsets: Record<string, Toolset>;
}

/** One parent icon on the Repo Identity card: the `menus` section of `pulpfixer.json`, keyed by menu id. */
export interface ActionMenu {
  /** Tooltip of the parent icon. Absent: the menu id. */
  label?: string;
  /** Codicon of the parent icon. Absent: `list-tree`. */
  icon?: string;
  /**
   * Child action ids, in menu order. Membership stays on each action's `menu`: an id here that does not
   * belong to this menu is ignored, and a member missing from the list is shown after these.
   */
  items?: string[];
  /** When exactly one child is visible, the card draws that action instead of this parent. */
  promoteSingle?: boolean;
}

/** Per-action overrides in the `actions` section of `pulpfixer.json`, keyed by action id (`install`, `deploy:staging`, a custom command's name). */
export interface ActionOverride {
  featured?: boolean;
  /** The name editors show for the action (button tooltip, menu row). Absent: pf's own. See `isActionLabel`. */
  label?: string;
  icon?: string;
  when?: string[];
  /**
   * Menu this action's button belongs to. Beats a custom command's own `menu`.
   * `""` takes the action out of a menu its command named. Absent: no override.
   */
  menu?: string;
}

/**
 * When an editor shows an action's button. All listed conditions must hold:
 * `changes` (uncommitted files), `unpushed` (local commits no remote has), `pfBehind` (the global pf was
 * built from an older stack version than the repo's versions.json).
 */
export const ACTION_CONDITIONS = ['changes', 'unpushed', 'pfBehind'] as const;
export type ActionCondition = (typeof ACTION_CONDITIONS)[number];

/** A `when` value (a condition name or a list of them) reduced to the known names; undefined when it is neither. */
export function parseWhen(v: unknown): string[] | undefined {
  const list = typeof v === 'string' ? [v] : Array.isArray(v) ? v : undefined;
  if (!list) return undefined;
  const known = new Set<string>(ACTION_CONDITIONS);
  return [...new Set(list.filter((x): x is string => typeof x === 'string' && known.has(x.trim())).map((x) => x.trim()))];
}

/** A name `actions.<id>.label` may hold: one line of plain text, not blank, at most 120 characters once trimmed. */
export function isActionLabel(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  const text = v.trim();
  return text !== '' && text.length <= 120 && !/[\u0000-\u001f\u007f]/.test(text);
}

/** A codicon name: lowercase letters, digits and dashes (`rocket`, `cloud-upload`). */
export const ICON_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/** What the agent may be granted on AWS. A missing list means no limit from this layer. */
export interface AgentAwsScope {
  scopes?: string[];
  regions?: string[];
  maxTtlMinutes?: number;
  /**
   * Fix actions (`service operation`, e.g. `ecs update-service`) the agent may ask to run, each approved
   * by the user one call at a time. Missing means none: it is opt-in on the user's profile, and a repo can only narrow it.
   */
  actions?: string[];
}

/** A named project profile in `~/.pf/config.json`: which AWS account to use and how far the agent may go. Nothing secret. */
export interface ProfileConfig {
  aws?: {
    /** Profile name in ~/.aws/config. */
    profile?: string;
    /** 12-digit account id the profile must resolve to. */
    account?: string;
    region?: string;
  };
  agent?: { aws?: AgentAwsScope };
}

/** How a role asks the user before a tool changes something. */
export const ROLE_APPROVALS = ['dialog', 'terminal', 'yubikey'] as const;
export type RoleApproval = (typeof ROLE_APPROVALS)[number];

/** A tool name pf serves (`pf_aws_describe`). `pf_role` is added for every role. */
export const ROLE_TOOL_NAME = /^pf_[a-z0-9_]{1,64}$/;
/** A skill name a role may allow. */
export const ROLE_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** A role variable name. */
export const ROLE_VAR_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
export const ROLE_VAR_MAX = 30;
export const ROLE_VAR_VALUE_MAX = 200;
export const ROLE_SUMMARY_MAX = 200;
export const ROLE_CONTEXT_MAX = 8;
export const ROLE_ACCOUNT_MAX = 80;

/** Same shape as `PROFILE_NAME` in profiles.ts. Kept here so config does not import profiles. */
const ROLE_PROFILE_NAME = /^[a-zA-Z0-9][\w.-]{0,63}$/;
const SECRET_VAR = /secret|password|token|credential/i;
const ACCESS_KEY = /(?:AKIA|ASIA)[0-9A-Z]{16}/;
const ONE_LINE = /[\r\n\u0000-\u001f\u007f]/;

/**
 * Why a role variable cannot be stored. A variable is text the agent is meant to see
 * (a cluster name, a service). It is never a secret.
 */
export function roleVarProblem(key: string, value: string): string | null {
  if (!ROLE_VAR_KEY.test(key)) return `"${key}" is not a variable name (a letter, then letters, digits or _)`;
  if (SECRET_VAR.test(key)) return `"${key}" looks like a secret; a role variable is shown to the agent`;
  if (value.length > ROLE_VAR_VALUE_MAX) return `"${key}" is longer than ${ROLE_VAR_VALUE_MAX} characters`;
  if (ONE_LINE.test(value)) return `"${key}" must be one line`;
  if (ACCESS_KEY.test(value)) return `"${key}" looks like an access key; a role variable cannot hold one`;
  return null;
}

/** Why a context path cannot be stored. Where it points is checked when the role is used. */
export function contextPathProblem(spec: string): string | null {
  const raw = spec.trim();
  if (!raw) return 'a context path is empty';
  if (raw.length > 300) return `"${raw}" is too long`;
  if (ONE_LINE.test(raw)) return `"${raw}" has a control character`;
  if (!/\.(md|txt)$/i.test(raw)) return `"${raw}" must be a .md or .txt file`;
  return null;
}

/** Why a YubiKey OATH account name cannot be stored. The name is not a code. */
export function yubikeyAccountProblem(name: string): string | null {
  const n = name.trim();
  if (!n) return 'a YubiKey approval needs the OATH account name (--yubikey-account)';
  if (n.length > ROLE_ACCOUNT_MAX) return 'the YubiKey account name is too long';
  if (ONE_LINE.test(n)) return 'the YubiKey account name must be one line';
  return null;
}

/**
 * A named agent role in `~/.pf/config.json`: which tools the agent may call, short variables,
 * and notes about how things are set up. Optional `profile` names a project profile. Nothing secret.
 */
export interface AgentRole {
  summary: string;
  /** Name of a project profile (`profiles`) this role uses. */
  profile?: string;
  tools: string[];
  /** Omitted means every skill. An empty list means none. */
  skills?: string[];
  vars?: Record<string, string>;
  /** Repo-relative notes, or files under `~/.pf/agent/roles/<name>/`. */
  context?: string[];
  approval: RoleApproval;
  /** OATH account `pf approve` asks when `approval` is `yubikey`. Never shown to the agent. */
  yubikeyAccount?: string;
}

/** A configurable shortcut: `pf <name>` runs `pf <target...>`. Lives in `shortcuts` of `pulpfixer.json` or `~/.pf/config.json`. */
export interface ShortcutDef {
  /** The pf argv it stands for, e.g. `['deploy', 'staging']`. */
  target: string[];
  summary?: string;
  group?: string;
}

/** A shortcut or action name: lowercase letters, digits and dashes, starting with a letter. */
export const SHORT_NAME = /^[a-z][a-z0-9-]{0,39}$/;

/**
 * An action id (`dev`, `git:push`, `name:pipe:dry-run`) or a menu id, as `buttonOrder` and a menu's `items` store them.
 * A letter, then letters, digits, and single `-` or `:` separators. At most 120 characters.
 */
export const SLOT_ID = /^[a-z][a-z0-9]*(?:[-:][a-z0-9]+)*$/;

/** True for a slot id. `__proto__` and a trailing separator never are. */
export function isSlotId(id: string): boolean {
  return id.length <= 120 && id !== '__proto__' && SLOT_ID.test(id);
}

/** The repo config file at the repo root. */
export const REPO_CONFIG = 'pulpfixer.json';
/** The name older pf versions wrote. Still read while no pulpfixer.json exists; `pf rp` converts it. */
export const LEGACY_REPO_CONFIG = 'pf.json';

/** The repo's config file name: pulpfixer.json, else a legacy pf.json not converted yet, else pulpfixer.json (to create). */
export function repoConfigName(root: string): string {
  return !exists(root, REPO_CONFIG) && exists(root, LEGACY_REPO_CONFIG) ? LEGACY_REPO_CONFIG : REPO_CONFIG;
}

export function repoConfigPath(root: string): string {
  return path.join(root, repoConfigName(root));
}

export function hasRepoConfig(root: string): boolean {
  return exists(root, REPO_CONFIG) || exists(root, LEGACY_REPO_CONFIG);
}

export type ConfigMigration =
  /** No config file at all. */
  | { state: 'none' }
  /** pulpfixer.json only. */
  | { state: 'current' }
  /** pf.json was renamed to pulpfixer.json (or would be, on a dry run). `removed`: it matched an existing pulpfixer.json and was deleted. */
  | { state: 'converted'; removed: boolean }
  /** Both exist and differ: pulpfixer.json is the one read, pf.json is left for the user to merge. */
  | { state: 'both' }
  | { state: 'failed'; error: string };

/**
 * Convert a legacy pf.json to pulpfixer.json. The content is kept as is (the format did not change), so this
 * is a rename. A pf.json identical to an existing pulpfixer.json is deleted; one that differs is never touched.
 */
export function migrateRepoConfig(root: string, opts: { dryRun?: boolean } = {}): ConfigMigration {
  const legacy = path.join(root, LEGACY_REPO_CONFIG);
  const current = path.join(root, REPO_CONFIG);
  if (!fs.existsSync(legacy)) return { state: fs.existsSync(current) ? 'current' : 'none' };
  const same = fs.existsSync(current) && readText(current)?.trim() === readText(legacy)?.trim();
  if (fs.existsSync(current) && !same) return { state: 'both' };
  if (opts.dryRun) return { state: 'converted', removed: same };
  try {
    if (same) fs.rmSync(legacy);
    else fs.renameSync(legacy, current);
    return { state: 'converted', removed: same };
  } catch (e) {
    return { state: 'failed', error: (e as Error).message };
  }
}

/** Repo config: `pulpfixer.json` (or a legacy `pf.json`) at the repo root. */
export interface RepoConfig {
  /** Links the repo to its record in `~/.pf/repos/<id>.json` (see `repo-link.ts`). Written by `pf rp`. */
  id?: string;
  name?: string;
  commands: Record<string, CustomCommand>;
  /** Toolsets: `commands` entries that hold tools (`pf <set> <tool>`). Absent when there are none. */
  toolsets?: Record<string, Toolset>;
  /** Overrides for the buttons `pf actions` lists (`featured`, `icon`, `menu`), by action id. */
  actions?: Record<string, ActionOverride>;
  /** Parent icons the Repo Identity card opens as a menu (`pf actions menu`). Keyed by menu id. */
  menus?: Record<string, ActionMenu>;
  /**
   * Top-level button slots (action ids and menu ids) in the order the card shows them (`pf actions move`).
   * Absent: pf's own order. Ids not listed follow that order after these.
   */
  buttonOrder?: string[];
  /** Shortcuts this repo adds (`pf shortcut add --repo`): `pf <name>` runs `pf <target...>`. */
  shortcuts?: Record<string, ShortcutDef>;
  /** Name of the user's profile this repo uses. */
  profile?: string;
  /** What the repo asks for. It can only narrow the profile's limits, never widen them. */
  agent?: { aws?: AgentAwsScope };
  /**
   * Settings of the pulpfixer extension's Background Tone (`@pulpfixer/ext-pulpfixer-vscode`): `color`, `logo`, ... The extension
   * reads and writes this section itself; `pf rp` sets `logo`. Kept as a plain object, pf does not interpret it.
   */
  bgTone?: Record<string, unknown>;
}

/** User config: `~/.pf/config.json`. */
export interface UserConfig {
  /** Agent CLI used to run prompt-only skills: cursor-agent, claude or codex. Auto-detected when unset. */
  agent?: string;
  /** Extra directories scanned for skills. */
  skillDirs?: string[];
  profiles?: Record<string, ProfileConfig>;
  /** Profile used when neither a flag, PF_PROFILE nor pulpfixer.json names one. */
  defaultProfile?: string;
  /** Named tool and context bundles for `pf agent --role`. Absent means `pf agent` serves every tool. */
  agentRoles?: Record<string, AgentRole>;
  /** Role `pf agent` uses when neither `--role` nor `PF_AGENT_ROLE` names one. */
  defaultAgentRole?: string;
  /** The user's own shortcuts (`pf shortcut add`): `pf <name>` runs `pf <target...>`. */
  shortcuts?: Record<string, ShortcutDef>;
  /** Model per agent CLI for small one-shot tasks such as commit messages (`{ "claude": "haiku" }`); `""` keeps the agent's default. Checked where it is used. */
  quickModel?: Partial<Record<'claude' | 'cursor' | 'codex', string>>;
}

const isObj = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const strList = (v: unknown): string[] | undefined => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : undefined);

/** Keep only well-formed fields of an `agent.aws` block. */
export function parseAgentAwsScope(v: unknown): AgentAwsScope | undefined {
  if (!isObj(v)) return undefined;
  const scopes = strList(v.scopes);
  const regions = strList(v.regions);
  const ttl = typeof v.maxTtlMinutes === 'number' && v.maxTtlMinutes > 0 ? Math.floor(v.maxTtlMinutes) : undefined;
  const actions = strList(v.actions);
  return { ...(scopes ? { scopes } : {}), ...(regions ? { regions } : {}), ...(ttl ? { maxTtlMinutes: ttl } : {}), ...(actions ? { actions } : {}) };
}

export function parseProfile(v: unknown): ProfileConfig {
  if (!isObj(v)) return {};
  const out: ProfileConfig = {};
  if (isObj(v.aws)) {
    const a = v.aws;
    const pick = (k: string) => (typeof a[k] === 'string' && (a[k] as string).trim() ? { [k]: (a[k] as string).trim() } : {});
    out.aws = { ...pick('profile'), ...pick('account'), ...pick('region') };
  }
  const scope = isObj(v.agent) ? parseAgentAwsScope(v.agent.aws) : undefined;
  if (scope) out.agent = { aws: scope };
  return out;
}

function parseRoleVars(v: unknown): Record<string, string> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(v)) {
    if (key === '__proto__' || typeof value !== 'string') continue;
    if (roleVarProblem(key, value)) continue;
    if (Object.keys(out).length >= ROLE_VAR_MAX) break;
    out[key] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * One role, or undefined when it cannot be trusted: no summary, no tools, a bad approval,
 * or `yubikey` without an account. A bad variable is dropped. A bad tool or context path
 * drops the role, so an allowlist is never silently widened or narrowed by a typo.
 */
export function parseAgentRole(v: unknown): AgentRole | undefined {
  if (!isObj(v)) return undefined;
  const summary = typeof v.summary === 'string' ? v.summary.trim() : '';
  if (!summary || summary.length > ROLE_SUMMARY_MAX || ONE_LINE.test(summary)) return undefined;
  if (!Array.isArray(v.tools) || v.tools.length === 0) return undefined;
  const tools: string[] = [];
  for (const item of v.tools) {
    if (typeof item !== 'string') return undefined;
    const name = item.trim();
    if (!ROLE_TOOL_NAME.test(name)) return undefined;
    if (!tools.includes(name)) tools.push(name);
  }
  if (!tools.length) return undefined;
  let approval: RoleApproval = 'dialog';
  if (v.approval !== undefined) {
    if (typeof v.approval !== 'string' || !(ROLE_APPROVALS as readonly string[]).includes(v.approval)) return undefined;
    approval = v.approval as RoleApproval;
  }
  let yubikeyAccount: string | undefined;
  if (approval === 'yubikey') {
    if (typeof v.yubikeyAccount !== 'string' || yubikeyAccountProblem(v.yubikeyAccount)) return undefined;
    yubikeyAccount = v.yubikeyAccount.trim();
  }
  let profile: string | undefined;
  if (v.profile !== undefined) {
    if (typeof v.profile !== 'string' || !ROLE_PROFILE_NAME.test(v.profile.trim())) return undefined;
    profile = v.profile.trim();
  }
  let skills: string[] | undefined;
  if (v.skills !== undefined) {
    if (!Array.isArray(v.skills)) return undefined;
    skills = [];
    for (const item of v.skills) {
      if (typeof item !== 'string') return undefined;
      const name = item.trim();
      if (!name) continue;
      if (!ROLE_SKILL_NAME.test(name)) return undefined;
      if (!skills.includes(name)) skills.push(name);
    }
  }
  let context: string[] | undefined;
  if (v.context !== undefined) {
    if (!Array.isArray(v.context)) return undefined;
    context = [];
    for (const item of v.context) {
      if (typeof item !== 'string') return undefined;
      const spec = item.trim();
      if (!spec) continue;
      if (contextPathProblem(spec)) return undefined;
      if (!context.includes(spec)) context.push(spec);
    }
    if (context.length > ROLE_CONTEXT_MAX) return undefined;
  }
  const vars = parseRoleVars(v.vars);
  return {
    summary,
    ...(profile ? { profile } : {}),
    tools,
    ...(skills ? { skills } : {}),
    ...(vars ? { vars } : {}),
    ...(context ? { context } : {}),
    approval,
    ...(yubikeyAccount ? { yubikeyAccount } : {}),
  };
}

/** Keep only well-formed roles. A bad name or a bad role is dropped. */
export function parseAgentRoles(v: unknown): Record<string, AgentRole> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, AgentRole> = {};
  for (const [name, role] of Object.entries(v)) {
    if (name === '__proto__' || !SHORT_NAME.test(name)) continue;
    const parsed = parseAgentRole(role);
    if (parsed) out[name] = parsed;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * A menu id (`services`), `''` when the value is empty (an override that leaves the menu), or undefined when
 * it is not a short name. A bad name is ignored, the same way a bad icon is.
 */
export function parseMenuRef(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const name = v.trim();
  if (name === '') return '';
  return SHORT_NAME.test(name) ? name : undefined;
}

/** Keep only well-formed entries of the `actions` section (a bad icon name is dropped, the rest is kept). */
export function parseActionOverrides(v: unknown): Record<string, ActionOverride> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, ActionOverride> = {};
  for (const [id, o] of Object.entries(v)) {
    if (id === '__proto__' || !isObj(o)) continue;
    const when = parseWhen(o.when);
    const menu = parseMenuRef(o.menu);
    const entry: ActionOverride = {
      ...(typeof o.featured === 'boolean' ? { featured: o.featured } : {}),
      ...(isActionLabel(o.label) ? { label: o.label.trim() } : {}),
      ...(typeof o.icon === 'string' && ICON_NAME.test(o.icon) ? { icon: o.icon } : {}),
      ...(when ? { when } : {}),
      ...(menu !== undefined ? { menu } : {}),
    };
    if (Object.keys(entry).length) out[id] = entry;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Slot ids from an array. A bad entry is dropped, duplicates too; undefined when nothing usable remains. */
export function parseButtonOrder(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of v) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!isSlotId(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out.length ? out : undefined;
}

/**
 * Keep only well-formed entries of the `menus` section. A bad id or a value that is not an object is dropped.
 * An entry may be empty: the card then uses the id as the label and `list-tree` as the icon.
 * `items` keeps slot ids only. `promoteSingle` is kept only when it is a boolean.
 */
export function parseMenus(v: unknown): Record<string, ActionMenu> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, ActionMenu> = {};
  for (const [id, o] of Object.entries(v)) {
    if (id === '__proto__' || !SHORT_NAME.test(id) || !isObj(o)) continue;
    // A label with a control character is dropped; the id is still a menu.
    const label = typeof o.label === 'string' && o.label.trim() && !/[\u0000-\u001f\u007f]/.test(o.label) ? o.label.trim() : undefined;
    const icon = typeof o.icon === 'string' && ICON_NAME.test(o.icon) ? o.icon : undefined;
    const items = parseButtonOrder(o.items);
    const promoteSingle = typeof o.promoteSingle === 'boolean' ? o.promoteSingle : undefined;
    out[id] = {
      ...(label ? { label } : {}),
      ...(icon ? { icon } : {}),
      ...(items ? { items } : {}),
      ...(promoteSingle !== undefined ? { promoteSingle } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Keep only well-formed entries of a `shortcuts` section: a valid name, a non-empty list of non-empty
 * strings as the target. A bad entry is dropped, the rest is kept. `group` and `summary` are plain text.
 */
export function parseShortcuts(v: unknown): Record<string, ShortcutDef> | undefined {
  if (!isObj(v)) return undefined;
  const out: Record<string, ShortcutDef> = {};
  for (const [name, o] of Object.entries(v)) {
    if (!SHORT_NAME.test(name) || !isObj(o)) continue;
    const target = Array.isArray(o.target) ? o.target : typeof o.target === 'string' ? o.target.trim().split(/\s+/) : [];
    if (!target.length || target.some((t) => typeof t !== 'string' || !t.trim())) continue;
    out[name] = {
      target: (target as string[]).map((t) => t.trim()),
      ...(typeof o.summary === 'string' && o.summary.trim() ? { summary: o.summary.trim() } : {}),
      ...(typeof o.group === 'string' && o.group.trim() ? { group: o.group.trim() } : {}),
    };
  }
  return Object.keys(out).length ? out : undefined;
}

/** One custom command, or undefined when it is neither a string nor an object with a `run` string. */
export function parseCustomCommand(v: unknown): CustomCommand | undefined {
  if (typeof v === 'string') return { run: v };
  if (!isObj(v) || typeof v.run !== 'string') return undefined;
  const o = v as unknown as CustomCommand;
  const when = parseWhen(o.when);
  const menu = parseMenuRef(o.menu);
  return {
    run: o.run,
    ...(typeof o.description === 'string' ? { description: o.description } : {}),
    ...(typeof o.group === 'string' ? { group: o.group } : {}),
    ...(typeof o.cwd === 'string' ? { cwd: o.cwd } : {}),
    ...(o.message === true ? { message: true } : {}),
    ...(typeof o.icon === 'string' && ICON_NAME.test(o.icon) ? { icon: o.icon } : {}),
    ...(typeof o.featured === 'boolean' ? { featured: o.featured } : {}),
    ...(when ? { when } : {}),
    ...(menu ? { menu } : {}),
  };
}

/**
 * A `commands` section: entries with a `run` are commands; an entry with a `commands` object and no `run` is a
 * toolset (tools of its own, and toolsets inside it, down to `MAX_TOOLSET_DEPTH` levels). Anything else is dropped.
 * Names are `SHORT_NAME`s for toolsets and for the tools inside them; a top-level command keeps today's rule (any name).
 */
export function parseCommandTree(v: unknown): { commands: Record<string, CustomCommand>; toolsets: Record<string, Toolset> } {
  const commands: Record<string, CustomCommand> = {};
  const toolsets: Record<string, Toolset> = {};
  if (!isObj(v)) return { commands, toolsets };
  for (const [name, raw] of Object.entries(v)) {
    if (name === '__proto__') continue;
    const cmd = parseCustomCommand(raw);
    if (cmd) {
      commands[name] = cmd;
      continue;
    }
    const set = SHORT_NAME.test(name) ? parseToolset(raw, 1) : undefined;
    if (set) toolsets[name] = set;
  }
  return { commands, toolsets };
}

function parseToolset(v: unknown, depth: number): Toolset | undefined {
  if (!isObj(v) || v.run !== undefined || !isObj(v.commands) || depth > MAX_TOOLSET_DEPTH) return undefined;
  const commands: Record<string, CustomCommand> = {};
  const toolsets: Record<string, Toolset> = {};
  for (const [name, raw] of Object.entries(v.commands)) {
    if (name === '__proto__' || !SHORT_NAME.test(name)) continue;
    const cmd = parseCustomCommand(raw);
    if (cmd) {
      commands[name] = cmd;
      continue;
    }
    const inner = parseToolset(raw, depth + 1);
    if (inner) toolsets[name] = inner;
  }
  const when = parseWhen(v.when);
  const menu = parseMenuRef(v.menu);
  return {
    ...(typeof v.description === 'string' ? { description: v.description } : {}),
    ...(typeof v.group === 'string' ? { group: v.group } : {}),
    ...(typeof v.icon === 'string' && ICON_NAME.test(v.icon) ? { icon: v.icon } : {}),
    ...(typeof v.featured === 'boolean' ? { featured: v.featured } : {}),
    ...(when ? { when } : {}),
    ...(menu ? { menu } : {}),
    commands,
    toolsets,
  };
}

/** What `resolveCustom` found for a command line. */
export type CustomResolved =
  | { kind: 'command'; /** Names from the top: `['data', 'fetch']`. */ path: string[]; cmd: CustomCommand; rest: string[] }
  | { kind: 'toolset'; path: string[]; toolset: Toolset }
  | { kind: 'missing'; path: string[]; toolset: Toolset; name: string };

/**
 * Walk `args` through the repo's commands and toolsets: `['data', 'fetch', '--x']` is the command `fetch` of the
 * toolset `data` with `['--x']` left over. Null when the first word is neither a command nor a toolset. A toolset
 * with nothing (or a flag) after it is the toolset itself; an unknown word inside one is `missing`.
 */
export function resolveCustom(config: Pick<RepoConfig, 'commands' | 'toolsets'>, args: readonly string[]): CustomResolved | null {
  const first = args[0];
  if (first === undefined) return null;
  if (Object.hasOwn(config.commands, first)) return { kind: 'command', path: [first], cmd: config.commands[first]!, rest: args.slice(1) };
  let set = config.toolsets && Object.hasOwn(config.toolsets, first) ? config.toolsets[first] : undefined;
  if (!set) return null;
  const path = [first];
  let at = 1;
  for (;;) {
    const word = args[at];
    if (word === undefined || word.startsWith('-')) return { kind: 'toolset', path, toolset: set };
    if (Object.hasOwn(set.commands, word)) return { kind: 'command', path: [...path, word], cmd: set.commands[word]!, rest: args.slice(at + 1) };
    if (Object.hasOwn(set.toolsets, word)) {
      set = set.toolsets[word]!;
      path.push(word);
      at++;
      continue;
    }
    return { kind: 'missing', path, toolset: set, name: word };
  }
}

/** The toolset at `path` (`['data', 'deep']`), or undefined. */
export function toolsetAt(config: Pick<RepoConfig, 'toolsets'>, path: readonly string[]): Toolset | undefined {
  let set: Toolset | undefined;
  let level: Record<string, Toolset> | undefined = config.toolsets;
  for (const name of path) {
    set = level && Object.hasOwn(level, name) ? level[name] : undefined;
    if (!set) return undefined;
    level = set.toolsets;
  }
  return set;
}

/** The menu id the card groups a toolset's tools under: the toolset's own `menu`, else its path (`data-deep`). */
export function toolsetMenuId(config: Pick<RepoConfig, 'toolsets'>, path: readonly string[]): string {
  const own = toolsetAt(config, path)?.menu;
  if (own) return own;
  return path.join('-').slice(0, 40).replace(/-+$/, '');
}

/** Every runnable tool of the repo's toolsets, depth first: its path, id (`data:fetch`) and definition. */
export function listTools(config: Pick<RepoConfig, 'toolsets'>): { path: string[]; id: string; cmd: CustomCommand; toolset: string[] }[] {
  const out: { path: string[]; id: string; cmd: CustomCommand; toolset: string[] }[] = [];
  const walk = (set: Toolset, path: string[]): void => {
    for (const [name, cmd] of Object.entries(set.commands)) out.push({ path: [...path, name], id: [...path, name].join(':'), cmd, toolset: path });
    for (const [name, inner] of Object.entries(set.toolsets)) walk(inner, [...path, name]);
  };
  for (const [name, set] of Object.entries(config.toolsets ?? {})) walk(set, [name]);
  return out;
}

export function loadRepoConfig(root: string): RepoConfig {
  const raw = readJson<{ id?: unknown; name?: unknown; commands?: unknown; actions?: unknown; menus?: unknown; buttonOrder?: unknown; shortcuts?: unknown; profile?: unknown; agent?: unknown; bgTone?: unknown }>(repoConfigPath(root));
  const { commands, toolsets } = parseCommandTree(raw?.commands);
  const actions = parseActionOverrides(raw?.actions);
  const menus = parseMenus(raw?.menus);
  const buttonOrder = parseButtonOrder(raw?.buttonOrder);
  const shortcuts = parseShortcuts(raw?.shortcuts);
  const scope = isObj(raw?.agent) ? parseAgentAwsScope(raw.agent.aws) : undefined;
  return {
    ...(typeof raw?.id === 'string' && raw.id.trim() ? { id: raw.id.trim() } : {}),
    ...(typeof raw?.name === 'string' ? { name: raw.name } : {}),
    commands,
    ...(Object.keys(toolsets).length ? { toolsets } : {}),
    ...(actions ? { actions } : {}),
    ...(menus ? { menus } : {}),
    ...(buttonOrder ? { buttonOrder } : {}),
    ...(shortcuts ? { shortcuts } : {}),
    ...(typeof raw?.profile === 'string' && raw.profile.trim() ? { profile: raw.profile.trim() } : {}),
    ...(scope ? { agent: { aws: scope } } : {}),
    ...(isObj(raw?.bgTone) ? { bgTone: raw.bgTone } : {}),
  };
}

export type SectionWrite = { ok: true; changed: boolean } | { ok: false; error: string };

/**
 * Merge `values` into an object section of the repo config (`bgTone`), creating the file when there is none.
 * Keeps every other key, the indentation and the trailing newline. A file that is not a JSON object (or a section
 * that is not an object) is never overwritten. With `dryRun` nothing is written, `changed` says whether it would be.
 */
export function setRepoConfigSection(root: string, section: string, values: Record<string, unknown>, opts: { dryRun?: boolean } = {}): SectionWrite {
  const file = repoConfigPath(root);
  const name = path.basename(file);
  const text = readText(file);
  let doc: Record<string, unknown> = {};
  if (text !== null && text.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isObj(parsed)) return { ok: false, error: `${name} is not a JSON object` };
      doc = parsed;
    } catch {
      return { ok: false, error: `${name} is not valid JSON` };
    }
  }
  const current = doc[section];
  if (current !== undefined && !isObj(current)) return { ok: false, error: `"${section}" in ${name} is not an object` };
  const next = { ...(current ?? {}) } as Record<string, unknown>;
  let changed = false;
  for (const [k, v] of Object.entries(values)) {
    if (k === '__proto__' || JSON.stringify(next[k]) === JSON.stringify(v)) continue;
    // A value of undefined removes the key.
    if (v === undefined) delete next[k];
    else next[k] = v;
    changed = true;
  }
  if (!changed) return { ok: true, changed: false };
  if (opts.dryRun) return { ok: true, changed: true };
  doc[section] = next;
  const indent = text ? (/^([ \t]+)"/m.exec(text)?.[1] ?? 2) : 2;
  try {
    fs.writeFileSync(file, JSON.stringify(doc, null, indent) + (text === null || text.trim() === '' || text.endsWith('\n') ? '\n' : ''));
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, error: `could not write ${name}: ${(e as Error).message}` };
  }
}

/**
 * Set or remove one top-level key of the repo config (`buttonOrder`). A value of `undefined` removes the key.
 * Same file rules as `setRepoConfigSection`: a file that is not a JSON object is never overwritten.
 */
export function setRepoConfigKey(root: string, key: string, value: unknown, opts: { dryRun?: boolean } = {}): SectionWrite {
  if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key) || key === '__proto__') return { ok: false, error: `bad config key "${key}"` };
  const file = repoConfigPath(root);
  const name = path.basename(file);
  const text = readText(file);
  let doc: Record<string, unknown> = {};
  if (text !== null && text.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isObj(parsed)) return { ok: false, error: `${name} is not a JSON object` };
      doc = parsed;
    } catch {
      return { ok: false, error: `${name} is not valid JSON` };
    }
  }
  const has = Object.hasOwn(doc, key);
  if (value === undefined) {
    if (!has) return { ok: true, changed: false };
    delete doc[key];
  } else if (has && JSON.stringify(doc[key]) === JSON.stringify(value)) {
    return { ok: true, changed: false };
  } else {
    doc[key] = value;
  }
  if (opts.dryRun) return { ok: true, changed: true };
  const indent = text ? (/^([ \t]+)"/m.exec(text)?.[1] ?? 2) : 2;
  try {
    fs.writeFileSync(file, JSON.stringify(doc, null, indent) + (text === null || text.trim() === '' || text.endsWith('\n') ? '\n' : ''));
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, error: `could not write ${name}: ${(e as Error).message}` };
  }
}

export function userConfigPath(): string {
  return path.join(pfHome(), 'config.json');
}

export function loadUserConfig(): UserConfig {
  const raw = readJson<UserConfig & Record<string, unknown>>(userConfigPath()) ?? {};
  const { profiles, defaultProfile, shortcuts: rawShortcuts, agentRoles, defaultAgentRole, ...rest } = raw;
  const shortcuts = parseShortcuts(rawShortcuts);
  const roles = parseAgentRoles(agentRoles);
  const roleDefault = typeof defaultAgentRole === 'string' && SHORT_NAME.test(defaultAgentRole.trim()) ? defaultAgentRole.trim() : undefined;
  return {
    ...rest,
    ...(shortcuts ? { shortcuts } : {}),
    ...(isObj(profiles) ? { profiles: Object.fromEntries(Object.entries(profiles).map(([k, v]) => [k, parseProfile(v)])) } : {}),
    ...(typeof defaultProfile === 'string' && defaultProfile.trim() ? { defaultProfile: defaultProfile.trim() } : {}),
    ...(roles ? { agentRoles: roles } : {}),
    ...(roleDefault ? { defaultAgentRole: roleDefault } : {}),
  };
}

interface History {
  /** Last menu entry run, keyed by repo root. */
  menu?: Record<string, string>;
}

function historyPath(): string {
  return path.join(pfHome(), 'history.json');
}

/** The menu entry this repo ran last, so the menu can start on it. */
export function lastMenuChoice(key: string): string | undefined {
  return readJson<History>(historyPath())?.menu?.[key];
}

/** Remember the menu entry just chosen. Never throws. */
export function rememberMenuChoice(key: string, name: string): void {
  const history = readJson<History>(historyPath()) ?? {};
  writeHomeFile('history.json', JSON.stringify({ ...history, menu: { ...(history.menu ?? {}), [key]: name } }, null, 2) + '\n');
}

/** Write a file under the pf home; returns false (never throws) when the home is read-only. */
export function writeHomeFile(rel: string, content: string): boolean {
  try {
    const p = path.join(pfHome(), rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
    return true;
  } catch {
    return false;
  }
}

/**
 * Merge `values` into an object section of `~/.pf/config.json` (a value of `undefined` removes the key),
 * keeping every other key. A file that is not a JSON object, or a section that is not an object, is never
 * overwritten. With `dryRun` nothing is written, `changed` says whether it would be.
 */
export function setUserConfigSection(section: string, values: Record<string, unknown>, opts: { dryRun?: boolean } = {}): SectionWrite {
  const file = userConfigPath();
  const text = readText(file);
  let doc: Record<string, unknown> = {};
  if (text !== null && text.trim() !== '') {
    try {
      const parsed: unknown = JSON.parse(text);
      if (!isObj(parsed)) return { ok: false, error: `${file} is not a JSON object` };
      doc = parsed;
    } catch {
      return { ok: false, error: `${file} is not valid JSON` };
    }
  }
  const current = doc[section];
  if (current !== undefined && !isObj(current)) return { ok: false, error: `"${section}" in ${file} is not an object` };
  const next = { ...(current ?? {}) } as Record<string, unknown>;
  let changed = false;
  for (const [k, v] of Object.entries(values)) {
    if (k === '__proto__' || JSON.stringify(next[k]) === JSON.stringify(v)) continue;
    if (v === undefined) delete next[k];
    else next[k] = v;
    changed = true;
  }
  if (!changed) return { ok: true, changed: false };
  if (opts.dryRun) return { ok: true, changed: true };
  if (Object.keys(next).length) doc[section] = next;
  else delete doc[section];
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n');
    fs.renameSync(tmp, file);
    return { ok: true, changed: true };
  } catch (e) {
    return { ok: false, error: `could not write ${file}: ${(e as Error).message}` };
  }
}
