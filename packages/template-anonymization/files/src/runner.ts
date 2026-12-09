import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Runs the stages of a plan. The jobs of a stage run at the same time, at most `limit` at once; the next stage
 * starts only when every job of the stage before has worked. When a job fails, no new job of its stage is
 * started, the ones already running finish, and every later job is skipped (a child table would otherwise be
 * written before its parent).
 */

export type JobStatus = 'ok' | 'failed' | 'skipped';

export interface JobResult {
  id: string;
  status: JobStatus;
  /** Exit code (0 for ok, a number for failed, undefined for skipped). */
  code?: number;
  ms: number;
  /** Where its output was kept. */
  log?: string;
}

/** Starts one job and resolves with its exit code. It must not reject for a job that simply failed. */
export type StartJob = (id: string) => Promise<{ code: number; log?: string }>;

export interface RunOptions {
  limit: number;
  /** Called when a job starts / ends, for progress lines. */
  onStart?: (id: string) => void;
  onDone?: (result: JobResult) => void;
  now?: () => number;
}

export async function runStages(stages: readonly (readonly string[])[], start: StartJob, options: RunOptions): Promise<{ ok: boolean; results: JobResult[] }> {
  if (!Number.isInteger(options.limit) || options.limit < 1) throw new Error('limit must be a whole number of at least 1');
  const now = options.now ?? Date.now;
  const results: JobResult[] = [];
  let failed = false;

  const skip = (id: string): void => {
    const r: JobResult = { id, status: 'skipped', ms: 0 };
    results.push(r);
    options.onDone?.(r);
  };

  for (const stage of stages) {
    if (failed) {
      for (const id of stage) skip(id);
      continue;
    }
    const queue = [...stage];
    const worker = async (): Promise<void> => {
      for (;;) {
        if (failed) return;
        const id = queue.shift();
        if (id === undefined) return;
        options.onStart?.(id);
        const t0 = now();
        let outcome: { code: number; log?: string };
        try {
          outcome = await start(id);
        } catch {
          outcome = { code: 1 };
        }
        const r: JobResult = { id, status: outcome.code === 0 ? 'ok' : 'failed', code: outcome.code, ms: now() - t0, ...(outcome.log ? { log: outcome.log } : {}) };
        results.push(r);
        options.onDone?.(r);
        if (r.status === 'failed') failed = true;
      }
    };
    await Promise.all(Array.from({ length: Math.min(options.limit, stage.length) }, worker));
    for (const id of queue) skip(id); // not started because a job of this stage failed
  }
  return { ok: !failed, results };
}

/** Calls `onLine` for each complete line of a stream of chunks (and the last partial one at the end). */
export function lineSplitter(onLine: (line: string) => void): { push(chunk: Buffer | string): void; end(): void } {
  let rest = '';
  return {
    push(chunk) {
      rest += chunk.toString();
      let i: number;
      while ((i = rest.indexOf('\n')) >= 0) {
        onLine(rest.slice(0, i).replace(/\r$/, ''));
        rest = rest.slice(i + 1);
      }
    },
    end() {
      if (rest) onLine(rest);
      rest = '';
    },
  };
}

export interface SpawnOptions {
  /** The program and its leading arguments (`process.execPath`, its flags and the pf script). */
  command: readonly string[];
  /** The arguments for one job (`['<name>', 'job', '<id>', '--yes']`). */
  argsFor(id: string): string[];
  cwd: string;
  /** A folder for one log file per job (created, mode 0700; the files are 0600). */
  logDir: string;
  /** Where the prefixed output goes (stderr). */
  say: (line: string) => void;
}

/**
 * A `StartJob` that runs each job as its own process: no shell, an argument list, the current environment (where
 * the keys and AWS settings are) and nothing secret on the command line. Output is shown with the job id in front
 * and kept in `<logDir>/<id>.log`.
 */
export function spawnJobs(o: SpawnOptions): StartJob {
  fs.mkdirSync(o.logDir, { recursive: true, mode: 0o700 });
  return (id) =>
    new Promise((resolve) => {
      const log = path.join(o.logDir, `${id}.log`);
      const out = fs.createWriteStream(log, { flags: 'w', mode: 0o600 });
      const [program, ...lead] = o.command;
      const child = spawn(program!, [...lead, ...o.argsFor(id)], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, NO_COLOR: '1' } });
      const lines = lineSplitter((line) => {
        out.write(`${line}\n`);
        o.say(`[${id}] ${line}`);
      });
      child.stdout.on('data', (c: Buffer) => lines.push(c));
      child.stderr.on('data', (c: Buffer) => lines.push(c));
      const done = (code: number): void => {
        lines.end();
        out.end(() => resolve({ code, log }));
      };
      child.on('error', (e) => {
        lines.push(`could not start: ${e.message}\n`);
        done(127);
      });
      child.on('close', (code, signal) => done(code ?? (signal ? 128 : 1)));
    });
}
