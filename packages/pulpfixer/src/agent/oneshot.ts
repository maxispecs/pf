import { spawn } from 'node:child_process';
import type { AgentId, AgentInfo } from './agents.js';

/**
 * Ask an agent CLI one question and get its plain text answer back: no pf persona, no MCP tools, and no
 * edit permission (print mode has no permission dialog, so a tool that needs one is refused). The caller
 * puts everything the agent needs into the prompt and falls back when this returns null.
 * Flags for claude and cursor-agent are checked against their `--help`; codex's `exec` is the documented
 * non-interactive form (read-only sandbox by default).
 */
export function oneshotArgv(agent: AgentInfo, prompt: string, cwd: string): string[] {
  if (agent.id === 'claude') return [agent.bin, '-p', '--output-format', 'text', prompt];
  if (agent.id === 'codex') return [agent.bin, 'exec', prompt];
  return [agent.bin, '-p', '--output-format', 'text', '--workspace', cwd, prompt];
}

/** How to sign in to each agent CLI, for the hint after a login failure. */
export const LOGIN_COMMANDS: Record<AgentId, string> = {
  claude: 'claude auth login',
  cursor: 'cursor-agent login',
  codex: 'codex login',
};

const LOGIN_FAILURE = /\b(auth\w*|log ?in|logged in|oauth|token|unauthori[sz]ed|credentials?|api key)\b/i;

/** True when an agent's failure reason reads like it is not signed in. */
export function isLoginFailure(reason: string): boolean {
  return LOGIN_FAILURE.test(reason);
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const REASON_MAX = 200;

/** One line out of a failed run's stderr: the first line that says something, without color codes. */
export function failureReason(stderr: string, code: number | null): string {
  const line = stderr
    .replace(ANSI, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l && !/^at /.test(l));
  const text = line ?? (code === null ? 'it was stopped' : `it exited with code ${code}`);
  return text.length > REASON_MAX ? `${text.slice(0, REASON_MAX - 1)}…` : text;
}

export interface AgentTextOptions {
  timeoutMs?: number;
  /** Told why there is no answer (the agent's first stderr line, a timeout, a start failure, or an empty reply). */
  onError?: (reason: string) => void;
}

/** The agent's stdout, or null when it could not start, failed, timed out or said nothing. stdin is not connected; stderr is read only for the failure reason. */
export function agentText(agent: AgentInfo, prompt: string, cwd: string, opts: AgentTextOptions = {}): Promise<string | null> {
  const argv = oneshotArgv(agent, prompt, cwd);
  return new Promise((resolve) => {
    let out = '';
    let errText = '';
    let settled = false;
    const done = (v: string | null, reason?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = v && v.trim() ? v : null;
      if (!text) opts.onError?.(reason ?? 'it replied with nothing');
      resolve(text);
    };
    const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' };
    delete env.FORCE_COLOR;
    const timeoutMs = opts.timeoutMs ?? 90_000;
    const child = spawn(argv[0]!, argv.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], env });
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      done(null, `no answer after ${Math.round(timeoutMs / 1000)}s`);
    }, timeoutMs);
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (chunk: string) => {
      out += chunk;
      if (out.length > 200_000) child.kill('SIGTERM');
    });
    child.stderr!.setEncoding('utf8');
    child.stderr!.on('data', (chunk: string) => {
      if (errText.length < 8_000) errText += chunk;
    });
    child.on('error', (e) => done(null, e.message));
    child.on('close', (code) => (code === 0 ? done(out) : done(null, failureReason(errText || out, code))));
  });
}
