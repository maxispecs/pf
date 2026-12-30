import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pfHome } from '@pulpfixer/kit/constants';
import { readJson } from '@pulpfixer/kit/util';
import type { AgentInfo } from './agents.js';
import { SERVER_NAME } from './mcp.js';
import { TOOLS, type Tool } from './tools.js';

export interface LaunchFile {
  path: string;
  contents: string;
}

export interface Launch {
  argv: string[];
  /** Written before the CLI starts. Empty for a dry run. */
  files: LaunchFile[];
  /** The CLI writes stream-json events on stdout (a `once` task), for `runStreaming` to show. */
  stream?: boolean;
}

export interface LaunchInput {
  persona: string;
  /** The user's task. Empty starts an interactive session. */
  prompt: string;
  cwd: string;
  /** argv of `pf mcp`. Defaults to this process, so `pnpm dev` and a built install both work. */
  serverArgv?: string[];
  /** Claude reads the MCP server from here. */
  mcpConfigPath?: string;
  /** Tools the server will serve, to pick the ones Claude may run unasked. Defaults to the built-in tools. */
  tools?: Tool[];
  /** pf profile the server uses (`pf agent --profile`). */
  profile?: string;
  /** Agent role the server uses (`pf agent --role`). Cursor cannot take one per launch. */
  role?: string;
  /**
   * Run the task and exit, so the caller continues. Claude and Cursor use print mode (`-p`) with
   * stream-json output, which `runStreaming` shows as it arrives.
   * An empty prompt still starts an interactive session.
   */
  once?: boolean;
}

export interface McpServerOptions {
  /** pf profile for this session. */
  profile?: string;
  /** Agent role for this session. The server then lists only that role's tools. */
  role?: string;
  /** Refuse approvals the client cannot show as an elicitation (set when approval tools run unasked). */
  requireElicitation?: boolean;
}

/** argv that serves pf tools: this executable, plus `mcp`, plus the repo when one is known. */
export function mcpServerArgv(cwd?: string, opts: McpServerOptions = {}): string[] {
  const argv = [process.execPath, ...process.execArgv, process.argv[1] ?? '', 'mcp'];
  if (cwd) argv.push('--cwd', cwd);
  if (opts.profile) argv.push('--profile', opts.profile);
  if (opts.role) argv.push('--role', opts.role);
  if (opts.requireElicitation) argv.push('--require-elicitation');
  return argv;
}

export function claudeMcpConfigPath(): string {
  return path.join(pfHome(), 'agent', 'mcp.json');
}

function mcpJson(serverArgv: string[]): string {
  const [command, ...args] = serverArgv;
  return JSON.stringify({ mcpServers: { [SERVER_NAME]: { command, args } } }, null, 2) + '\n';
}

/**
 * pf tools Claude may run without asking: read-only ones, and the ones that ask the user themselves
 * through an elicitation (the server is started with --require-elicitation, so they never fall back
 * to an approval Claude did not show). Writes and deploys stay behind Claude's own prompt.
 */
function claudeAllowedTools(tools: Tool[]): string[] {
  return tools.filter((t) => t.readOnly || t.asksUser).map((t) => `mcp__${SERVER_NAME}__${t.name}`);
}

/**
 * How to start one agent CLI with the pf persona and the pf MCP server.
 * Claude takes the persona as a system prompt (flags checked against `claude --help`).
 * Codex takes MCP servers through `-c`; its `--help` could not be run here (the packaged
 * binary was missing), so the persona is placed in front of the prompt, which Codex reads.
 * Cursor has no system-prompt flag (`cursor-agent --help`), so the persona leads the prompt,
 * and the MCP server is registered separately in ~/.cursor/mcp.json.
 */
export function buildLaunch(agent: AgentInfo, input: LaunchInput): Launch {
  const profile = input.profile ? { profile: input.profile } : {};
  const role = input.role ? { role: input.role } : {};
  const serverArgv = input.serverArgv ?? mcpServerArgv(input.cwd, { ...profile, ...role, requireElicitation: agent.id === 'claude' });
  const prompt = input.prompt.trim();
  if (agent.id === 'claude') {
    const configPath = input.mcpConfigPath ?? claudeMcpConfigPath();
    // `--mcp-config` and `--allowedTools` are variadic (`<configs...>`, `<tools...>`): each one
    // consumes every following argument until the next flag. The task has to come after a
    // single-value option (`--append-system-prompt`), or Claude treats it as another tool name
    // and opens an interactive session with no prompt.
    // `-p` prints the reply and exits. `--permission-mode acceptEdits` lets the write through:
    // print mode has no permission dialog. Both are single-value or boolean, so they stay ahead of
    // the variadic flags and do not swallow the task. stream-json in print mode needs `--verbose`.
    const once = Boolean(input.once && prompt);
    const argv = [
      agent.bin,
      ...(once ? ['-p', '--permission-mode', 'acceptEdits', '--output-format', 'stream-json', '--verbose'] : []),
      '--mcp-config',
      configPath,
      ...claudeAllowedTools(input.tools ?? TOOLS).flatMap((t) => ['--allowedTools', t]),
      '--append-system-prompt',
      input.persona,
    ];
    if (prompt) argv.push(prompt);
    return { argv, files: [{ path: configPath, contents: mcpJson(serverArgv) }], ...(once ? { stream: true } : {}) };
  }
  if (agent.id === 'codex') {
    const [command, ...args] = serverArgv;
    const argv = [
      agent.bin,
      '-c',
      `mcp_servers.${SERVER_NAME}.command=${JSON.stringify(command)}`,
      '-c',
      `mcp_servers.${SERVER_NAME}.args=${JSON.stringify(args)}`,
      prompt ? `${input.persona}\n\n${prompt}` : input.persona,
    ];
    return { argv, files: [] };
  }
  const once = Boolean(input.once && prompt);
  const argv = [agent.bin, ...(once ? ['-p', '--output-format', 'stream-json'] : []), '--workspace', input.cwd];
  const text = prompt ? `${input.persona}\n\n${prompt}` : input.persona;
  argv.push(text);
  return { argv, files: [], ...(once ? { stream: true } : {}) };
}

export function cursorMcpPath(): string {
  return path.join(os.homedir(), '.cursor', 'mcp.json');
}

/** Merge the pf server into an MCP config, keeping every other server and key. */
export function withPulpfixerServer(current: Record<string, unknown>, serverArgv: string[]): Record<string, unknown> {
  const [command, ...args] = serverArgv;
  const servers = current.mcpServers && typeof current.mcpServers === 'object' ? (current.mcpServers as Record<string, unknown>) : {};
  return { ...current, mcpServers: { ...servers, [SERVER_NAME]: { command, args } } };
}

export function cursorMcpRegistered(file = cursorMcpPath()): boolean {
  const json = readJson<{ mcpServers?: Record<string, unknown> }>(file);
  return Boolean(json?.mcpServers && SERVER_NAME in json.mcpServers);
}

/** Add the pf server to a Cursor MCP config. No project cwd: Cursor starts it in the workspace. */
export function writeCursorMcp(file = cursorMcpPath()): boolean {
  try {
    const current = readJson<Record<string, unknown>>(file) ?? {};
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(withPulpfixerServer(current, mcpServerArgv()), null, 2) + '\n');
    return true;
  } catch {
    return false;
  }
}
