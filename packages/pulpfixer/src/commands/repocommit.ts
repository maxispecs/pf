import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { readLastChat, type Chat } from '@pulpfixer/kit/chats';
import type { Context } from '@pulpfixer/kit/context';
import { capture, runCmd } from '@pulpfixer/kit/exec';
import { err } from '@pulpfixer/kit/ui/palette';
import { pick } from '@pulpfixer/kit/ui/picker';
import { ask } from '@pulpfixer/kit/ui/prompt';
import { badgeLabel, h2, termLine, ul } from '@pulpfixer/kit/ui/text';
import { interactive, takeFlag, takeOption } from '@pulpfixer/kit/util';
import { agentText, isLoginFailure, LOGIN_COMMANDS, quickModel } from '../agent/oneshot.js';
import { resolveAgent, type AgentChoice } from '../agent/agents.js';
import {
  buildCommitPrompt,
  buildDiffExcerpt,
  changedFiles,
  changedPaths,
  commitArgs,
  fitSubject,
  hidesContent,
  labelsFromFiles,
  mechanicalMessage,
  parseAgentMessage,
  splitStatus,
  type CommitMessage,
  type SplitStatus,
  type UntrackedFile,
} from '../repocommit.js';

/**
 * `pf repo commit` (shortcut `pf g`): commit everything uncommitted (staged, unstaged and untracked). The coding
 * agent writes a short message that says what the changed files do, from the git status, the diff stat and an
 * excerpt of the diff (the most recent Cursor chat of the repo is added as context when there is one). Without
 * an agent (or with `--no-agent`), or when it gives nothing (the warning says why), the message is a line of labels
 * made from the changed files, else the chat's first request. It always shows the files and the message and asks
 * first (`--yes` without a terminal). Never pushes.
 */

export const REPO_COMMIT_USAGE =
  'pf repo commit [-m <message>] [--chat <id>] [--agent <name>] [--model <name>] [--no-agent] [--dry-run] [--yes]';

export interface CommitDeps {
  /** Ask an agent for text; replaced in tests. */
  agentText?: typeof agentText;
  /** The last chat of a folder; replaced in tests. */
  readChat?: (folder: string, id?: string) => Chat | null;
  /** Which agent to use; replaced in tests so they do not depend on the CLIs installed here. */
  choose?: (ctx: Context, flag: string | undefined) => AgentChoice;
}

const fail = (msg: string, code = 1): number => {
  process.stderr.write(`${badgeLabel('error', err())} ${msg}\n`);
  return code;
};

const git = (root: string, ...args: string[]) => capture(['git', ...args], { cwd: root });

/** A `-m` value as a message: the first paragraph is the subject, the rest the body. */
export function messageFromFlag(text: string): CommitMessage | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const [first = '', ...rest] = trimmed.split('\n');
  return { subject: first.trim(), body: rest.join('\n').trim() };
}

const LABEL: Record<string, string> = { '??': 'new', ' M': 'modified', 'M ': 'modified', MM: 'modified', ' D': 'deleted', 'D ': 'deleted', 'A ': 'added', AM: 'added', 'R ': 'renamed' };

function describeFiles(s: SplitStatus): string[] {
  const all = [...s.staged, ...s.unstaged.filter((u) => !s.staged.some((e) => e.path === u.path)), ...s.untracked];
  const lines = all.slice(0, 30).map((e) => `${LABEL[e.code] ?? e.code.trim()}: ${e.path}`);
  if (all.length > 30) lines.push(`and ${all.length - 30} more`);
  return lines;
}

function showPlan(files: string[], m: CommitMessage): void {
  const c = err();
  process.stderr.write(`${h2('Files', c)}\n${ul(files, c)}\n\n${h2('Message', c)}\n${c.bold(m.subject)}\n${m.body ? `\n${m.body}\n` : ''}\n`);
}

const chooseAgent = (ctx: Context, flag: string | undefined): AgentChoice => resolveAgent({ flag, env: process.env.PF_AGENT, configured: ctx.user.agent });

const UNTRACKED_MAX_FILES = 15;
const UNTRACKED_HEAD_BYTES = 4000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;

/** `git diff` of everything uncommitted (staged and unstaged, against HEAD, or the index in a repo with no commit yet). Empty on failure. */
function readDiff(root: string): string {
  const base = ['--no-color', '--no-ext-diff', '--no-textconv', '--unified=2'];
  for (const args of [['diff', 'HEAD', ...base], ['diff', '--cached', ...base]]) {
    const r = spawnSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: GIT_MAX_BUFFER, env: { ...process.env, NO_COLOR: '1' } });
    if (r.status === 0) return r.stdout;
  }
  return '';
}

/** The start of each new untracked file (text only, regular files, a few of them), for the agent. */
function readUntracked(root: string, paths: string[]): UntrackedFile[] {
  const out: UntrackedFile[] = [];
  for (const p of paths.slice(0, UNTRACKED_MAX_FILES)) {
    if (hidesContent(p)) {
      out.push({ path: p, text: null });
      continue;
    }
    let text: string | null = null;
    try {
      const abs = path.join(root, p);
      const st = fs.lstatSync(abs);
      if (st.isFile()) {
        const fd = fs.openSync(abs, 'r');
        try {
          const buf = Buffer.alloc(Math.min(st.size, UNTRACKED_HEAD_BYTES));
          fs.readSync(fd, buf, 0, buf.length, 0);
          if (!buf.includes(0)) text = buf.toString('utf8');
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {
      text = null;
    }
    out.push({ path: p, text });
  }
  return out;
}

/** The message the agent writes from the changes themselves (the diff, plus the last chat as context when there is one). Null when there is no usable agent or it gave nothing. */
async function messageFromAgent(
  ctx: Context,
  root: string,
  chat: Chat | null,
  opts: { agentFlag: string | undefined; modelFlag: string | undefined; status: string; untracked: string[] },
  deps: CommitDeps,
): Promise<CommitMessage | null> {
  const c = err();
  const choice = (deps.choose ?? chooseAgent)(ctx, opts.agentFlag);
  if (!choice.agent || choice.missing || choice.unknown) {
    if (opts.agentFlag || choice.requested) process.stderr.write(`${badgeLabel('warning', c)} agent "${choice.requested ?? opts.agentFlag}" is not available\n`);
    return null;
  }
  const { model, error } = quickModel(choice.agent.id, opts.modelFlag, ctx.user.quickModel);
  if (error) {
    process.stderr.write(`${badgeLabel('warning', c)} ${error}, using ${choice.agent.label}'s default model\n`);
  }
  const stat = git(root, 'diff', '--stat', 'HEAD');
  const diff = buildDiffExcerpt(readDiff(root), readUntracked(root, opts.untracked));
  const prompt = buildCommitPrompt({ chat, status: opts.status, stat: stat.ok ? stat.stdout : '', diff });
  process.stderr.write(`${c.dim(`asking ${choice.agent.label}${model ? ` (${model})` : ''} to describe the changes...`)}\n`);
  let reason = '';
  const reply = await (deps.agentText ?? agentText)(choice.agent, prompt, root, { onError: (r) => (reason = r), ...(model ? { model } : {}) });
  const parsed = reply ? parseAgentMessage(reply) : null;
  if (!parsed) {
    const why = reason ? `: ${reason}` : '';
    process.stderr.write(`${badgeLabel('warning', c)} ${choice.agent.label} gave no usable message${why}\n`);
    if (isLoginFailure(reason)) {
      process.stderr.write(`  ${c.dim('sign in with')} ${termLine(LOGIN_COMMANDS[choice.agent.id], c)} ${c.dim('or pick another agent with')} ${termLine('--agent <name>', c)}\n`);
    }
    return null;
  }
  // One brief line of labels ("version badge, service update"): no conventional-commit prefix, no body, even if the agent added them.
  const subject = fitSubject(parsed.subject.replace(CONVENTIONAL_PREFIX, '').replace(/[.\s]+$/, ''));
  return subject ? { subject, body: '' } : null;
}

const CONVENTIONAL_PREFIX = /^(feat|fix|docs|chore|refactor|style|test|perf|build|ci)(\([^)]*\))?!?:\s*/i;

export async function runRepoCommit(ctx: Context, args: string[], deps: CommitDeps = {}): Promise<number> {
  const c = err();
  const rest = [...args];
  const dryRun = takeFlag(rest, '--dry-run', '-n');
  const yes = takeFlag(rest, '--yes', '-y');
  const noAgent = takeFlag(rest, '--no-agent');
  const message = takeOption(rest, '--message') ?? takeOption(rest, '-m');
  const chatId = takeOption(rest, '--chat');
  const agentFlag = takeOption(rest, '--agent');
  const modelFlag = takeOption(rest, '--model');
  if (rest.length) return fail(`unexpected argument "${rest[0]}". Usage: ${REPO_COMMIT_USAGE}`, 2);
  if (!ctx.repo) return fail('pf repo commit needs a repo. Run it inside a project directory.');
  const root = ctx.repo.root;
  if (!git(root, 'rev-parse', '--is-inside-work-tree').ok) return fail('pf repo commit needs a git repository. Run it inside one.');

  const porcelain = git(root, 'status', '--porcelain=v1', '-z', '-uall');
  if (!porcelain.ok) return fail(`git status failed: ${porcelain.stderr.trim() || 'unknown error'}`);
  const status = splitStatus(porcelain.stdout);
  const paths = changedPaths(status);
  if (!paths.length) {
    process.stderr.write(`${c.dim('nothing to commit, the working tree is clean')}\n`);
    return 0;
  }

  let msg: CommitMessage | null = null;
  if (message !== undefined) {
    msg = messageFromFlag(message);
    if (!msg) return fail('the message (-m) is empty', 2);
  } else {
    const chat = (deps.readChat ?? ((f, id) => readLastChat(f, id ? { id } : {})))(root, chatId);
    if (!chat && chatId) return fail(`no Cursor chat "${chatId}" found for this repo`);
    if (!noAgent) {
      const short = git(root, 'status', '--short', '-uall').stdout;
      msg = await messageFromAgent(ctx, root, chat, { agentFlag, modelFlag, status: short, untracked: status.untracked.map((e) => e.path) }, deps);
    }
    if (!msg) {
      msg = labelsFromFiles(changedFiles(status));
      if (msg && !noAgent) process.stderr.write(`${c.dim('using labels made from the changed files instead')}\n`);
    }
    if (!msg && chat) msg = mechanicalMessage(chat);
    if (!msg) {
      if (!chat) process.stderr.write(`${c.dim('no agent message and no Cursor chat found for this repo')}\n`);
      const typed = interactive() ? await ask('Commit message', { placeholder: 'what changed', validate: (v) => (v.trim() ? null : 'a message is needed') }) : null;
      msg = typed ? messageFromFlag(typed) : null;
      if (!msg) return fail(`no message to use. Pass one with ${termLine('pf repo commit -m "..."', c)}.`, 2);
    }
  }

  showPlan(describeFiles(status), msg);

  if (dryRun) {
    process.stderr.write(`${c.dim('would run')} ${termLine('git add -A', c)}\n${c.dim('would run')} ${termLine(`git ${commitArgs(msg).map((a) => (/^[\w./:=-]+$/.test(a) ? a : JSON.stringify(a))).join(' ')}`, c)}\n`);
    return 0;
  }

  if (!yes) {
    if (!interactive()) return fail(`pf repo commit changes the repo and needs a terminal to confirm. Pass ${termLine('--yes', c)} to commit.`, 2);
    for (;;) {
      const choice = await pick<'commit' | 'edit' | 'cancel'>(`Commit ${paths.length} file${paths.length === 1 ? '' : 's'}?`, [
        { value: 'commit', label: 'commit', hint: 'git add -A, then git commit' },
        { value: 'edit', label: 'edit the subject' },
        { value: 'cancel', label: 'cancel' },
      ]);
      if (!choice || choice === 'cancel') {
        process.stderr.write(`${c.dim('cancelled, nothing was committed')}\n`);
        return 130;
      }
      if (choice === 'commit') break;
      const subject = await ask('Subject', { initial: msg.subject, validate: (v) => (v.trim() ? null : 'a subject is needed') });
      if (subject) msg = { ...msg, subject: fitSubject(subject, 200) };
    }
  }

  const add = await runCmd({ argv: ['git', 'add', '-A'], cwd: root }, { base: root });
  if (add !== 0) return add;
  const code = await runCmd({ argv: ['git', ...commitArgs(msg)], cwd: root }, { base: root });
  if (code !== 0) return code;
  process.stderr.write(`${badgeLabel('success', c)} committed ${paths.length} file${paths.length === 1 ? '' : 's'}. ${c.dim('Push with')} ${termLine('pf gp', c)}\n`);
  return 0;
}
