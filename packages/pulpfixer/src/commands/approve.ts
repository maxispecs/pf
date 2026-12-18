import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { confirm } from '@pulpfixer/kit/ui/prompt';
import { pick } from '@pulpfixer/kit/ui/picker';
import { badgeLabel, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag } from '@pulpfixer/kit/util';
import { finishApproval, liveApprovals, oathTouch, type PendingApproval } from '../agent/approve.js';

const USAGE = 'pf approve [list | <id> | decline [<id>]]';
const ID_RE = /^[0-9a-f]{16}$/;

function fail(message: string, code = 2): number {
  process.stderr.write(`${badgeLabel('error', err())} ${message}\n`);
  return code;
}

function hasTerminal(): boolean {
  return Boolean(process.stdin.isTTY && process.stderr.isTTY);
}

function listPending(): number {
  const pending = liveApprovals();
  const c = out();
  if (pending.length === 0) {
    process.stdout.write(`${c.dim('No actions waiting for approval.')}\n`);
    return 0;
  }
  for (const item of pending) {
    process.stdout.write(`${c.bold(item.id)}  ${c.dim(item.mode)}\n${item.summary}\n\n`);
  }
  process.stderr.write(`${err().dim('Allow one with')} ${termLine('pf approve <id>', err())} ${err().dim('or decline it with')} ${termLine('pf approve decline <id>', err())}\n`);
  return 0;
}

function choose(pending: PendingApproval[], id: string | undefined): PendingApproval | number {
  if (id) {
    if (!ID_RE.test(id)) return fail(`"${id}" is not an approval id`);
    const found = pending.find((item) => item.id === id);
    if (!found) return fail(`no pending approval "${id}". ${termLine('pf approve list', err())} shows what is waiting.`);
    return found;
  }
  if (pending.length === 0) return fail('nothing is waiting for approval');
  if (pending.length > 1) return fail(`more than one action is waiting. Pass an id. ${termLine('pf approve list', err())}`);
  return pending[0]!;
}

async function decide(act: 'accept' | 'decline', id: string | undefined): Promise<number> {
  if (!hasTerminal()) return fail('pf approve needs a terminal. It always asks, and there is no --yes.');
  const pending = liveApprovals();
  const chosen = choose(pending, id);
  if (typeof chosen === 'number') return chosen;
  process.stderr.write(`${chosen.summary}\n`);
  if (act === 'decline') {
    const yes = await confirm('Decline this?', true);
    if (!yes) return 0;
  } else if (chosen.mode === 'yubikey') {
    process.stderr.write(`${err().dim(`YubiKey account: ${chosen.yubikeyAccount}`)}\n`);
  }
  const result = await finishApproval(chosen.id, act, {
    confirm: (question) => confirm(question, false),
    pick: async (title, choices) => pick(title, choices.map((choice) => ({ value: choice, label: choice }))),
    oath: (account) => oathTouch(account),
  });
  if (!result.ok) return fail(result.reason, 1);
  process.stderr.write(`${err().green('✓')} ${act === 'accept' ? 'allowed' : 'declined'}\n`);
  return 0;
}

export const approveCommand: Command = {
  name: 'approve',
  summary: 'Allow or decline an action an agent role is waiting on',
  group: 'Agent',
  usage: USAGE,
  async run(_ctx, args) {
    const rest = [...args];
    if (takeFlag(rest, '--yes')) return fail('pf approve always asks; there is no --yes');
    if (rest.includes('--dry-run') || rest.includes('-n')) return fail('pf approve has no dry run; it only records your answer');
    const sub = rest[0];
    if (!sub || sub === 'list' || sub === 'ls') return listPending();
    if (sub === 'decline') return decide('decline', rest[1]);
    if (rest.length > 1) return fail(`unexpected argument "${rest[1]}". ${termLine(USAGE, err())}`);
    return decide('accept', sub);
  },
};
