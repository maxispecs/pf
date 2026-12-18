import { spawn } from 'node:child_process';
import { formatCmd, type Cmd } from './exec.js';
import { RunCancelled, type RunMonitor } from './run-monitor.js';

/** A command that ran and did not succeed. `code` is its exit status (127: not found, 130: stopped by a signal). */
export class CommandFailed extends Error {
  constructor(
    message: string,
    readonly code: number,
  ) {
    super(message);
    this.name = 'CommandFailed';
  }
}

/** Splits a byte stream into lines as it arrives, keeping a partial last line for the next chunk. */
export class LineSplitter {
  private rest = '';
  private decoder = new TextDecoder('utf-8');

  push(chunk: Uint8Array | string): string[] {
    this.rest += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    const lines = this.rest.split('\n');
    this.rest = lines.pop() ?? '';
    return lines.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
  }

  /** The last line, when the stream ended without a newline. */
  end(): string[] {
    const tail = this.rest + this.decoder.decode();
    this.rest = '';
    return tail === '' ? [] : [tail];
  }
}

export interface MonitoredOptions {
  monitor: RunMonitor;
  env?: NodeJS.ProcessEnv;
  /** Directory the command's cwd is shown relative to. */
  base?: string;
  /** How long a command gets after SIGTERM before SIGKILL. Default 3 s. */
  killAfterMs?: number;
}

/**
 * Run a command with its output captured line by line into the monitor's log: no terminal for the child
 * (standard input is closed, so a prompt fails instead of hanging), a count of output lines as its only
 * progress. A cancel sends SIGTERM to the whole process group, then SIGKILL after `killAfterMs`, and the
 * run fails with `RunCancelled`; a non-zero exit fails with `CommandFailed`.
 */
export function runCmdMonitored(cmd: Cmd, opts: MonitoredOptions): Promise<void> {
  const { monitor } = opts;
  // The pipe a parent run keeps for a pf child is not this command's: a pf it starts must not write to a stray fd 3.
  const env = opts.env ?? Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'PF_RUN_EVENTS'));
  return new Promise((resolve, reject) => {
    if (monitor.signal.aborted) return reject(new RunCancelled());
    monitor.emit({ type: 'phase', phase: 'running' });
    monitor.log(`$ ${formatCmd(cmd, opts.base)}`, 'dim');
    // A group of its own on Unix, so the signal reaches what the shell started too.
    const detached = process.platform !== 'win32';
    const child = cmd.shell
      ? spawn(cmd.argv[0]!, { cwd: cmd.cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: true, env, detached })
      : spawn(cmd.argv[0]!, cmd.argv.slice(1), { cwd: cmd.cwd, stdio: ['ignore', 'pipe', 'pipe'], env, detached });

    let lines = 0;
    const out = new LineSplitter();
    const errs = new LineSplitter();
    const take = (list: string[]): void => {
      for (const line of list) {
        lines++;
        monitor.log(line);
      }
      if (list.length) monitor.emit({ type: 'counter', name: 'output lines', role: 'work', rows: lines });
    };
    child.stdout!.on('data', (c: Buffer) => take(out.push(c)));
    child.stderr!.on('data', (c: Buffer) => take(errs.push(c)));

    let killTimer: NodeJS.Timeout | undefined;
    const signalGroup = (sig: NodeJS.Signals): void => {
      try {
        if (detached && child.pid) process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {
        // already gone
      }
    };
    const onAbort = (): void => {
      monitor.log('stopping the command (SIGTERM)', 'warn');
      signalGroup('SIGTERM');
      killTimer = setTimeout(() => {
        monitor.log('it did not stop: SIGKILL', 'warn');
        signalGroup('SIGKILL');
      }, opts.killAfterMs ?? 3000);
    };
    monitor.signal.addEventListener('abort', onAbort, { once: true });

    const finish = (done: () => void): void => {
      if (killTimer) clearTimeout(killTimer);
      monitor.signal.removeEventListener('abort', onAbort);
      done();
    };
    child.on('error', (e: NodeJS.ErrnoException) =>
      finish(() => reject(new CommandFailed(e.code === 'ENOENT' ? `${cmd.argv[0]} not found on PATH` : e.message, e.code === 'ENOENT' ? 127 : 1))),
    );
    child.on('close', (code, signal) => {
      take([...out.end(), ...errs.end()]);
      finish(() => {
        if (monitor.signal.aborted) return reject(new RunCancelled());
        const status = code ?? (signal ? 130 : 1);
        if (status === 0) return resolve();
        reject(new CommandFailed(signal ? `the command was stopped by ${signal}` : `the command exited with code ${status}`, status));
      });
    });
  });
}
