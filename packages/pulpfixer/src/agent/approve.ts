import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ElicitResult } from '@pulpfixer/kit/agent-tool';
import { pfHome } from '@pulpfixer/kit/constants';
import { confirmOathTouch, type YkRun } from '@pulpfixer/plugin-yubikey';

/**
 * An approval the agent is waiting on, in `~/.pf/agent/approvals/<id>.json` (0600).
 * `pf approve` in another terminal writes the decision. The YubiKey code is never written.
 * A same-user process can write the file too: `terminal` is a second step, and `yubikey`
 * adds a touch after the action was shown. Neither is a signature bound to the request.
 */

export const APPROVAL_TTL_MS = 3 * 60_000;
const POLL_MS = 250;
const ID_RE = /^[0-9a-f]{16}$/;

export interface ApprovalDecision {
  action: 'accept' | 'decline';
  at: string;
  by: 'terminal' | 'yubikey';
  content?: Record<string, unknown>;
}

export interface PendingApproval {
  id: string;
  session: string;
  pid: number;
  summary: string;
  schema: Record<string, unknown>;
  mode: 'terminal' | 'yubikey';
  /** Read by `pf approve` only. Dropped once the decision is written. */
  yubikeyAccount?: string;
  createdAt: string;
  expiresAt: string;
  decision?: ApprovalDecision;
}

export interface ApprovalField {
  name: string;
  title: string;
  kind: 'boolean' | 'enum';
  choices?: string[];
}

interface Clock {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  pollMs?: number;
}

function approvalsDir(): string {
  return path.join(pfHome(), 'agent', 'approvals');
}

function approvalPath(id: string): string | null {
  if (!ID_RE.test(id)) return null;
  return path.join(approvalsDir(), `${id}.json`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isDecision(v: unknown): v is ApprovalDecision {
  if (!isObj(v)) return false;
  return (v.action === 'accept' || v.action === 'decline') && (v.by === 'terminal' || v.by === 'yubikey') && typeof v.at === 'string';
}

function isPending(v: unknown): v is PendingApproval {
  if (!isObj(v)) return false;
  if (typeof v.id !== 'string' || !ID_RE.test(v.id)) return false;
  if (typeof v.session !== 'string' || typeof v.pid !== 'number') return false;
  if (typeof v.summary !== 'string' || !isObj(v.schema)) return false;
  if (v.mode !== 'terminal' && v.mode !== 'yubikey') return false;
  if (typeof v.expiresAt !== 'string') return false;
  if (v.decision !== undefined && !isDecision(v.decision)) return false;
  if (v.mode === 'yubikey' && !v.decision && typeof v.yubikeyAccount !== 'string') return false;
  return true;
}

function readApproval(id: string): PendingApproval | null {
  const file = approvalPath(id);
  if (!file || !fs.existsSync(file)) return null;
  try {
    if (fs.statSync(file).size > 64_000) return null;
    const raw: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
    return isPending(raw) && raw.id === id ? raw : null;
  } catch {
    return null;
  }
}

function writeApproval(pending: PendingApproval): boolean {
  const file = approvalPath(pending.id);
  if (!file) return false;
  try {
    const dir = approvalsDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.chmodSync(dir, 0o700);
    const tmp = path.join(dir, `.${pending.id}.${process.pid}.tmp`);
    fs.writeFileSync(tmp, JSON.stringify(pending, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(tmp, file);
    fs.chmodSync(file, 0o600);
    return true;
  } catch {
    return false;
  }
}

function removeApproval(id: string): void {
  const file = approvalPath(id);
  if (!file) return;
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // a leftover request expires on the next list
  }
}

/** Fields `pf approve` can ask. Null when the schema has a field it cannot show. */
export function approvalFields(schema: Record<string, unknown>): ApprovalField[] | null {
  const props = schema.properties;
  if (props === undefined) return [];
  if (!isObj(props)) return null;
  const fields: ApprovalField[] = [];
  for (const [name, raw] of Object.entries(props)) {
    if (name === '__proto__' || !isObj(raw)) return null;
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : name;
    if (raw.type === 'boolean') {
      fields.push({ name, title, kind: 'boolean' });
      continue;
    }
    if (raw.type === 'string' && Array.isArray(raw.enum) && raw.enum.length > 0 && raw.enum.every((x) => typeof x === 'string' && x.trim())) {
      fields.push({ name, title, kind: 'enum', choices: raw.enum as string[] });
      continue;
    }
    return null;
  }
  return fields;
}

function storedSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const fields = approvalFields(schema);
  const properties: Record<string, unknown> = {};
  for (const field of fields ?? []) {
    properties[field.name] = field.kind === 'boolean' ? { type: 'boolean', title: field.title } : { type: 'string', title: field.title, enum: field.choices };
  }
  return { type: 'object', properties };
}

function expired(pending: PendingApproval, now: number): boolean {
  return Date.parse(pending.expiresAt) <= now || !alive(pending.pid);
}

/** Drop expired requests, requests whose server is gone, and requests already decided. */
export function liveApprovals(now = Date.now()): PendingApproval[] {
  const dir = approvalsDir();
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const live: PendingApproval[] = [];
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    const pending = readApproval(id);
    if (!pending || pending.decision || expired(pending, now)) {
      removeApproval(id);
      continue;
    }
    live.push(pending);
  }
  return live;
}

export interface CreateApproval {
  session: string;
  summary: string;
  schema: Record<string, unknown>;
  mode: 'terminal' | 'yubikey';
  yubikeyAccount?: string;
  now?: number;
}

/** Write a pending request. Null when it cannot be stored, or the schema cannot be asked. */
export function createApproval(input: CreateApproval): PendingApproval | null {
  if (approvalFields(input.schema) === null) return null;
  if (input.mode === 'yubikey' && !input.yubikeyAccount) return null;
  const now = input.now ?? Date.now();
  liveApprovals(now);
  const pending: PendingApproval = {
    id: crypto.randomBytes(8).toString('hex'),
    session: input.session,
    pid: process.pid,
    summary: input.summary.slice(0, 8000),
    schema: storedSchema(input.schema),
    mode: input.mode,
    ...(input.mode === 'yubikey' && input.yubikeyAccount ? { yubikeyAccount: input.yubikeyAccount } : {}),
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + APPROVAL_TTL_MS).toISOString(),
  };
  return writeApproval(pending) ? pending : null;
}

function toResult(pending: PendingApproval): ElicitResult {
  const decision = pending.decision;
  if (!decision) return { action: 'cancel', via: pending.mode };
  return { action: decision.action, ...(decision.content ? { content: decision.content } : {}), via: decision.by };
}

/**
 * Wait until `pf approve` decides this request, or it expires.
 * The result never carries the request id, the YubiKey account or a code.
 */
export async function waitForApproval(id: string, clock: Clock = {}): Promise<ElicitResult> {
  const now = () => clock.now?.() ?? Date.now();
  const sleep = clock.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const poll = clock.pollMs ?? POLL_MS;
  const pending = readApproval(id);
  if (!pending) return { action: 'cancel', via: 'terminal' };
  process.stderr.write('waiting for approval: run pf approve in another terminal\n');
  while (now() < Date.parse(pending.expiresAt)) {
    const cur = readApproval(id);
    if (cur?.decision) {
      const result = toResult(cur);
      removeApproval(id);
      return result;
    }
    if (!cur) return { action: 'cancel', via: pending.mode };
    await sleep(poll);
  }
  removeApproval(id);
  return { action: 'cancel', via: pending.mode };
}

/** Create a request and wait for it. Used by the MCP server. */
export async function requestApproval(input: CreateApproval & Clock): Promise<ElicitResult> {
  const pending = createApproval(input);
  if (!pending) return { action: 'cancel', via: input.mode };
  return waitForApproval(pending.id, input);
}

export interface ApprovalAsk {
  confirm(question: string): Promise<boolean>;
  pick(title: string, choices: string[]): Promise<string | null>;
  oath(account: string): { ok: true } | { ok: false; reason: string };
}

/**
 * Record the user's answer. Decline writes the decision immediately.
 * Accept asks each field, then the YubiKey when the request says so.
 * A failed touch writes nothing, so the request stays pending.
 */
export async function finishApproval(id: string, act: 'accept' | 'decline', ask: ApprovalAsk, now = Date.now()): Promise<{ ok: true } | { ok: false; reason: string }> {
  const pending = readApproval(id);
  if (!pending) return { ok: false, reason: `no pending approval "${id}"` };
  if (pending.decision) return { ok: false, reason: 'this request was already answered' };
  if (Date.parse(pending.expiresAt) <= now) return { ok: false, reason: 'this request has expired' };
  if (act === 'decline') {
    const decided = decide(pending, 'decline', undefined, now);
    return decided ? { ok: true } : { ok: false, reason: 'could not write the decision' };
  }
  const fields = approvalFields(pending.schema);
  if (!fields) return { ok: false, reason: 'this request has a field pf approve cannot ask' };
  const content: Record<string, unknown> = {};
  for (const field of fields) {
    if (field.kind === 'enum') {
      const choice = await ask.pick(field.title, field.choices ?? []);
      if (!choice) {
        const decided = decide(pending, 'decline', undefined, now);
        return decided ? { ok: true } : { ok: false, reason: 'could not write the decision' };
      }
      content[field.name] = choice;
      continue;
    }
    const yes = await ask.confirm(field.title);
    content[field.name] = yes;
    if (!yes) {
      const decided = decide(pending, 'decline', undefined, now);
      return decided ? { ok: true } : { ok: false, reason: 'could not write the decision' };
    }
  }
  if (fields.length === 0) {
    const yes = await ask.confirm('Allow this?');
    if (!yes) {
      const decided = decide(pending, 'decline', undefined, now);
      return decided ? { ok: true } : { ok: false, reason: 'could not write the decision' };
    }
    content.approve = true;
  }
  if (pending.mode === 'yubikey') {
    const touch = ask.oath(pending.yubikeyAccount ?? '');
    if (!touch.ok) return { ok: false, reason: touch.reason };
  }
  const decided = decide(pending, 'accept', content, now);
  return decided ? { ok: true } : { ok: false, reason: 'could not write the decision' };
}

function decide(pending: PendingApproval, action: 'accept' | 'decline', content: Record<string, unknown> | undefined, now: number): boolean {
  const { yubikeyAccount: _account, ...rest } = pending;
  const next: PendingApproval = {
    ...rest,
    decision: { action, at: new Date(now).toISOString(), by: pending.mode, ...(content ? { content } : {}) },
  };
  return writeApproval(next);
}

/** The real YubiKey check: ykman in this process, and the code stays here. */
export function oathTouch(account: string, run?: (argv: string[]) => YkRun): { ok: true } | { ok: false; reason: string } {
  return run ? confirmOathTouch(account, run) : confirmOathTouch(account);
}
