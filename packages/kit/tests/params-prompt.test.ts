import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseParamsInteractive, useParamAsker, type ParamAsker } from '../src/params-prompt.js';

const defs = {
  env: { required: true, choices: ['staging', 'production'], help: 'which environment' },
  limit: { type: 'number' as const, required: true },
  note: { required: true },
  force: { type: 'boolean' as const, required: true },
  page: { type: 'number' as const, default: 1 },
};

function asker(over: Partial<ParamAsker> & Pick<ParamAsker, 'ask' | 'pick'>): ParamAsker {
  return { tty: true, ...over };
}

test('a missing required flag is picked or asked, then parsed', async () => {
  const picked: string[] = [];
  const r = await parseParamsInteractive(
    { env: defs.env, limit: defs.limit },
    [],
    asker({
      pick: async (title, choices) => {
        picked.push(title);
        assert.deepEqual(choices, ['staging', 'production']);
        return 'production';
      },
      ask: async (q, opts) => {
        assert.match(q, /--limit/);
        assert.equal(opts?.validate?.('x'), '--limit must be a number');
        assert.equal(opts?.validate?.('3'), null);
        return '3';
      },
    }),
  );
  assert.deepEqual(picked, ['--env (which environment)']);
  assert.deepEqual(r, { values: { env: 'production', limit: 3 } });
});

test('a string flag is asked, and the flags given on the command line are consumed', async () => {
  const args = ['--note', 'hello', 'leftover'];
  const r = await parseParamsInteractive(
    { note: defs.note, env: defs.env },
    args,
    asker({
      pick: async () => 'staging',
      ask: async () => {
        throw new Error('note was given');
      },
    }),
  );
  assert.deepEqual(r, { values: { note: 'hello', env: 'staging' } });
  assert.deepEqual(args, ['leftover']);
});

test('without a terminal, or when the user cancels, the error is the one parseParams gives', async () => {
  const quiet = await parseParamsInteractive(defs, [], asker({ tty: false, ask: async () => 'x', pick: async () => 'staging' }));
  assert.match((quiet as { error: string }).error, /--env is required \(which environment\)/);

  let asked = 0;
  const cancelled = await parseParamsInteractive(
    { env: defs.env },
    [],
    asker({
      pick: async () => {
        asked += 1;
        return null;
      },
      ask: async () => null,
    }),
  );
  assert.equal(asked, 1);
  assert.match((cancelled as { error: string }).error, /--env is required/);
});

test('a bad value is not asked again, and a required boolean is not asked', async () => {
  let asked = 0;
  const bad = await parseParamsInteractive(
    { limit: defs.limit },
    ['--limit', 'x'],
    asker({
      ask: async () => {
        asked += 1;
        return '1';
      },
      pick: async () => null,
    }),
  );
  assert.equal(asked, 0);
  assert.match((bad as { error: string }).error, /must be a number/);

  const flag = await parseParamsInteractive(
    { force: defs.force },
    [],
    asker({
      ask: async () => {
        asked += 1;
        return 'yes';
      },
      pick: async () => null,
    }),
  );
  assert.equal(asked, 0);
  assert.match((flag as { error: string }).error, /--force is required/);
});

test('useParamAsker installs the asker parseParamsInteractive uses by default', async () => {
  useParamAsker(asker({ pick: async () => 'staging', ask: async () => 'hi' }));
  try {
    const r = await parseParamsInteractive({ env: defs.env, note: defs.note }, []);
    assert.deepEqual(r, { values: { env: 'staging', note: 'hi' } });
  } finally {
    useParamAsker(null);
  }
});
