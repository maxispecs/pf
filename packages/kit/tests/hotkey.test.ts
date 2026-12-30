import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_HOTKEY, parseHotkey } from '../src/hotkey.js';
import { SUITE_SETTINGS } from '../src/suite-settings.js';

const ok = (text: string) => {
  const r = parseHotkey(text);
  assert.ok('hotkey' in r, `expected ${text} to parse: ${'error' in r ? r.error : ''}`);
  return r.hotkey;
};

test('the default hotkey is option+space', () => {
  const h = ok(DEFAULT_HOTKEY);
  assert.deepEqual(h.modifiers, ['option']);
  assert.equal(h.keyCode, 49);
  assert.equal(h.text, 'option+space');
});

test('aliases and case are normalized, modifiers come in a fixed order', () => {
  const h = ok('  CMD + Alt + Shift + Ctrl + K ');
  assert.deepEqual(h.modifiers, ['ctrl', 'option', 'shift', 'cmd']);
  assert.equal(h.text, 'ctrl+option+shift+cmd+k');
  assert.equal(h.keyCode, 40);
  assert.equal(ok('command+enter').text, 'cmd+return');
  assert.equal(ok('control+esc').keyCode, 53);
  assert.equal(ok('alt+f5').keyCode, 96);
});

test('a hotkey needs a modifier and a known key', () => {
  for (const bad of ['space', 'option+', '+space', 'option+nope', 'hyper+space', 'option+space+k', '', 'option++space']) {
    assert.ok('error' in parseHotkey(bad), `"${bad}" should not parse`);
  }
});

test('the suite setting validates and stores the normalized text', () => {
  const def = SUITE_SETTINGS.switcherHotkey!;
  assert.equal(def.default, 'option+space');
  assert.deepEqual(def.normalize('Alt+Space'), { value: 'option+space' });
  assert.ok('error' in def.normalize('space'));
});
