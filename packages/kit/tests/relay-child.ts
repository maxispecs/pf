// A stand-in for `pf` in the relay tests: `node --conditions=source --import tsx relay-child.ts <mode>`.
import fs from 'node:fs';
import { RunCancelled, runSession, sessionExit } from '../src/run-monitor.js';

const mode = process.argv[2] ?? 'ok';

const result = await runSession({
  title: 'child',
  argv: process.argv.slice(2),
  async start({ monitor }) {
    monitor.emit({ type: 'phase', phase: 'running' });
    monitor.emit({ type: 'counter', name: 'rows', role: 'input', rows: 5, total: 10 });
    monitor.log('hello from the child');
    if (mode === 'plain') {
      process.stdout.write('plain out\n');
      process.stderr.write('plain err\n');
    }
    if (mode === 'ask') {
      const yes = await monitor.ask('really?');
      monitor.log(`answer ${yes}`);
    }
    if (mode === 'noise') {
      fs.writeSync(3, 'not json\n');
      fs.writeSync(3, `${JSON.stringify({ v: 2, e: { type: 'log', line: 'future' } })}\n`);
      fs.writeSync(3, `${JSON.stringify({ v: 1, e: { type: 'log', line: `${'x'.repeat(70000)}` } })}\n`);
      fs.writeSync(3, `${JSON.stringify({ v: 1, e: { type: 'log', line: 'after the noise\x1b[2J' } })}\n`);
    }
    if (mode === 'fail') throw new Error('child failed');
    if (mode === 'wait') {
      monitor.log('waiting');
      const keepAlive = setInterval(() => undefined, 1000);
      await new Promise<void>((_resolve, reject) => {
        if (monitor.signal.aborted) return reject(new RunCancelled());
        monitor.signal.addEventListener('abort', () => reject(new RunCancelled()), { once: true });
      }).finally(() => clearInterval(keepAlive));
    }
    monitor.emit({ type: 'phase', phase: 'done' });
  },
});
process.exit(sessionExit(result));
