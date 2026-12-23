import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { AgentRole } from '@pulpfixer/kit/config';
import { buildContext } from '@pulpfixer/kit/context';
import { pfHome } from '@pulpfixer/kit/constants';
import type { Tool } from '@pulpfixer/kit/agent-tool';
import { confirmOathTouch } from '@pulpfixer/plugin-yubikey';
import { mcpServerArgv } from '../src/agent/adapters.js';
import { createApproval, finishApproval, waitForApproval, type ApprovalAsk } from '../src/agent/approve.js';
import { handle } from '../src/agent/mcp.js';
import { buildPersona } from '../src/agent/persona.js';
import { loadRoleContext, roleLaunchPlan, rolePersona, selectRoleTools } from '../src/agent/roles.js';
import { json, mkRepo } from './helpers.js';

async function withHome<T>(home: string, fn: () => T | Promise<T>): Promise<T> {
  const prev = process.env.PF_HOME;
  process.env.PF_HOME = home;
  try {
    return await fn();
  } finally {
    if (prev === undefined) delete process.env.PF_HOME;
    else process.env.PF_HOME = prev;
  }
}

const stub = (name: string): Tool => ({ name, description: name, inputSchema: { type: 'object' }, readOnly: true, run: async () => ({ ok: true, text: name }) });

function role(over: Partial<AgentRole> = {}): AgentRole {
  return {
    summary: 'Diagnose this deployment',
    tools: ['pf_aws_describe'],
    vars: { cluster: 'web' },
    approval: 'yubikey',
    yubikeyAccount: 'slot-secret-99',
    ...over,
  };
}

const askYes: ApprovalAsk = {
  confirm: async () => true,
  pick: async (_title, choices) => choices[0] ?? null,
  oath: () => ({ ok: true }),
};

test('the persona and pf_role carry variables and notes, and never the YubiKey account', async () => {
  const repo = mkRepo({ '.git/HEAD': '', 'docs/aws.md': 'the api runs on ecs behind an alb\n' });
  const home = mkRepo({});
  const text = rolePersona('aws-troubleshoot', role({ context: ['docs/aws.md'], profile: 'acme' }));
  assert.match(text, /cluster = web/);
  assert.match(text, /pf profile acme/);
  assert.match(text, /pf approve/);
  assert.equal(text.includes('slot-secret-99'), false);

  const persona = buildPersona(buildContext(repo), [], { role: { name: 'aws-troubleshoot', role: role({ context: ['docs/aws.md'], profile: 'acme' }) } });
  assert.match(persona, /cluster = web/);
  assert.equal(persona.includes('slot-secret-99'), false);

  await withHome(home, async () => {
    const selected = selectRoleTools([stub('pf_aws_describe'), stub('pf_run')], role({ context: ['docs/aws.md'], profile: 'acme' }), 'aws-troubleshoot');
    assert.equal(selected.ok, true);
    if (!selected.ok) return;
    assert.deepEqual(selected.tools.map((t) => t.name), ['pf_role', 'pf_aws_describe']);
    const shown = await selected.tools[0]!.run(buildContext(repo), {}, undefined);
    assert.match(shown.text, /alb/);
    assert.match(shown.text, /cluster = web/);
    assert.equal(shown.text.includes('slot-secret-99'), false);

    const listed = await handle(buildContext(repo), { jsonrpc: '2.0', id: 1, method: 'tools/list' }, selected.tools);
    const names = ((listed as { result: { tools: { name: string }[] } }).result).tools.map((t) => t.name);
    assert.deepEqual(names, ['pf_role', 'pf_aws_describe']);
  });
});

test('a context path cannot leave the repo or the role directory', async () => {
  const repo = mkRepo({ '.git/HEAD': '', 'docs/aws.md': 'inside\n' });
  const leak = path.join(path.dirname(repo), `leak-${path.basename(repo)}.txt`);
  fs.writeFileSync(leak, 'token hunter2');
  const home = mkRepo({});
  try {
    await withHome(home, () => {
      const outside = loadRoleContext('aws', ['../' + path.basename(leak)], repo);
      assert.equal(outside.ok, false);
      assert.equal(JSON.stringify(outside).includes('hunter2'), false);
      const linked = path.join(repo, 'docs', 'link.md');
      fs.symlinkSync(leak, linked);
      const viaLink = loadRoleContext('aws', ['docs/link.md'], repo);
      assert.equal(viaLink.ok, false);
      const notes = loadRoleContext('aws', ['docs/aws.md'], repo);
      assert.equal(notes.ok, true);
      if (notes.ok) assert.match(notes.files[0]!.text, /inside/);
      const stray = path.join(home, 'notes.md');
      fs.writeFileSync(stray, 'not for the agent');
      assert.equal(loadRoleContext('aws', [stray], repo).ok, false);
    });
  } finally {
    fs.rmSync(leak, { force: true });
  }
});

test('a role launch refuses an unknown tool, a mismatched profile, and Cursor', () => {
  const base = { agentId: 'claude', roleName: 'aws', role: role({ profile: 'acme', tools: ['pf_aws_describe'] }), knownTools: ['pf_aws_describe'], knownSkills: [], profiles: { acme: {} }, contextOk: true };
  assert.equal(roleLaunchPlan(base).ok, true);
  assert.equal(roleLaunchPlan({ ...base, profileFlag: 'side' }).ok, false);
  assert.match(roleLaunchPlan({ ...base, agentId: 'cursor' }).ok ? '' : (roleLaunchPlan({ ...base, agentId: 'cursor' }) as { reason: string }).reason, /Cursor/);
  assert.equal(roleLaunchPlan({ ...base, role: role({ tools: ['pf_nope'] }) }).ok, false);
  assert.deepEqual(mcpServerArgv('/repo', { role: 'aws', profile: 'acme' }).slice(-4), ['--profile', 'acme', '--role', 'aws']);
  const missing = selectRoleTools([stub('pf_run')], role({ tools: ['pf_nope'] }), 'aws');
  assert.equal(missing.ok, false);
});

test('approval accepts, declines and expires without keeping a YubiKey code', async () => {
  const home = mkRepo({});
  await withHome(home, async () => {
    const schema = { type: 'object', properties: { approve: { type: 'boolean', title: 'Grant this access' } } };
    const pending = createApproval({ session: 's', summary: 'read ecs in eu-west-1', schema, mode: 'terminal' });
    assert.ok(pending);
    const file = path.join(pfHome(), 'agent', 'approvals', `${pending!.id}.json`);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);

    const declined = createApproval({ session: 's', summary: 'stop the task', schema, mode: 'terminal' });
    assert.equal((await finishApproval(declined!.id, 'decline', askYes)).ok, true);
    const declineResult = await waitForApproval(declined!.id, { now: () => Date.now(), sleep: async () => { throw new Error('already decided'); } });
    assert.equal(declineResult.action, 'decline');
    assert.equal(declineResult.via, 'terminal');

    let touched = false;
    const code = '654321';
    const keyed = createApproval({ session: 's', summary: 'reboot one instance', schema, mode: 'yubikey', yubikeyAccount: 'slot-secret-99' });
    const refused = await finishApproval(keyed!.id, 'accept', {
      confirm: async () => true,
      pick: async () => null,
      oath: (account) => {
        touched = true;
        return confirmOathTouch(account, () => ({ ok: true, status: 0, stdout: 'nope\n', stderr: '' }));
      },
    });
    assert.equal(refused.ok, false);
    assert.equal(touched, true);
    const still = fs.readFileSync(path.join(pfHome(), 'agent', 'approvals', `${keyed!.id}.json`), 'utf8');
    assert.equal(still.includes('nope'), false);
    assert.equal(still.includes('"decision"'), false);

    const allowed = await finishApproval(keyed!.id, 'accept', {
      confirm: async () => true,
      pick: async () => null,
      oath: (account) => confirmOathTouch(account, () => ({ ok: true, status: 0, stdout: `${code}\n`, stderr: '' })),
    });
    assert.equal(allowed.ok, true);
    const saved = fs.readFileSync(path.join(pfHome(), 'agent', 'approvals', `${keyed!.id}.json`), 'utf8');
    assert.equal(saved.includes(code), false);
    assert.equal(saved.includes('slot-secret-99'), false);
    assert.match(saved, /"by": "yubikey"/);
    const answer = await waitForApproval(keyed!.id, { now: () => Date.now(), sleep: async () => { throw new Error('already decided'); } });
    assert.equal(answer.action, 'accept');
    assert.equal(answer.via, 'yubikey');
    assert.equal(JSON.stringify(answer).includes(code), false);
    assert.equal(JSON.stringify(answer).includes('slot-secret-99'), false);

    const stale = createApproval({ session: 's', summary: 'too late', schema, mode: 'terminal', now: 1_000 });
    const timed = await waitForApproval(stale!.id, { now: () => 1_000 + 3 * 60_000, sleep: async () => { throw new Error('expired'); } });
    assert.equal(timed.action, 'cancel');
    assert.equal(JSON.stringify(timed).includes(stale!.id), false);
  });
});
