import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildContext } from '@pulpfixer/kit/context';
import { greeting } from '../src/hello.js';
import plugin from '../src/index.js';

/** Run `fn` with stdout captured. */
async function captureStdout(fn: () => Promise<number>): Promise<{ code: number; stdout: string }> {
  const chunks: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((s: string | Uint8Array) => (chunks.push(String(s)), true)) as typeof process.stdout.write;
  try {
    return { code: await fn(), stdout: chunks.join('') };
  } finally {
    process.stdout.write = write;
  }
}

test('the plugin has the shape pf loads', () => {
  assert.equal(plugin.name, '{{name}}');
  assert.ok(plugin.summary);
  assert.ok(Array.isArray(plugin.commands) && plugin.commands.length > 0);
  const names = plugin.commands.map((c) => c.name);
  assert.equal(new Set(names).size, names.length, 'command names are unique');
  for (const c of plugin.commands) {
    assert.match(c.name, /^[a-z][a-z0-9-]*$/);
    assert.ok(c.summary && c.usage, `${c.name} has a summary and a usage line`);
    assert.equal(typeof c.run, 'function');
  }
});

test('agent tools, when there are any, are named for the plugin and say whether they write', () => {
  const tools = plugin.tools?.(buildContext(process.cwd())) ?? [];
  for (const t of tools) {
    assert.ok(t.name.startsWith('pf_{{name}}_'.replaceAll('-', '_')), `${t.name} starts with pf_<plugin>_`);
    assert.equal(typeof t.readOnly, 'boolean');
  }
});

test('greeting', () => {
  assert.equal(greeting(undefined), 'hello world, from the {{name}} plugin');
  assert.equal(greeting('  Ana '), 'hello Ana, from the {{name}} plugin');
});

test('the command prints the greeting and exits 0', async () => {
  const command = plugin.commands.find((c) => c.name === '{{name}}');
  assert.ok(command);
  const r = await captureStdout(() => command.run(buildContext(process.cwd()), ['Ana']));
  assert.equal(r.code, 0);
  assert.equal(r.stdout, 'hello Ana, from the {{name}} plugin\n');
});
