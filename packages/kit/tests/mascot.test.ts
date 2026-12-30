import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mascotPixels, mascotSize, renderMascot, type MascotName, type PixelMascot } from '../src/ui/mascot.js';
import { OCTOPUS_BG, OCTOPUS_CHARS, OCTOPUS_FG, OCTOPUS_HALF_BG, OCTOPUS_HALF_CHARS, OCTOPUS_HALF_FG } from '../src/ui/octopus-art.js';
import { palette, stripAnsi, type Palette } from '../src/ui/palette.js';

const withColor = (on: boolean): Palette => ({ ...palette(process.stderr), on });
const PIXELS: PixelMascot[] = ['repo', 'update', 'agent'];
const NAMES: MascotName[] = [...PIXELS, 'commit'];

test('every mascot is a rectangle of known pixels with an even height', () => {
  for (const name of PIXELS) {
    const rows = mascotPixels(name);
    assert.equal(rows.length % 2, 0);
    for (const row of rows) assert.match(row, /^[.owkcrgyY]{24}$/);
  }
  assert.notDeepEqual(mascotPixels('repo'), mascotPixels('update'));
  assert.notDeepEqual(mascotPixels('update'), mascotPixels('agent'));
});

test('mascots have no plain version, and both color versions match their size', () => {
  assert.equal(renderMascot('repo', withColor(false)), '');
  for (const name of NAMES) {
    for (const flat of [false, true]) {
      const { width, height } = mascotSize(flat, name);
      const rows = renderMascot(name, withColor(true), true, flat).split('\n').slice(1);
      assert.equal(rows.length, height);
      for (const row of rows) {
        assert.equal(stripAnsi(row).length, width + 2);
        assert.ok(!row.includes('\x1b') || row.endsWith('\x1b[0m') || row.endsWith(' '), 'colors are reset');
      }
    }
  }
});

test('flat mascots use no block characters', () => {
  assert.doesNotMatch(stripAnsi(renderMascot('agent', withColor(true), false, true)), /[▀-▟]/);
});

test('the detailed octopus is a grid of cells with one color pair each, in both versions', () => {
  for (const [chars, fgs, bgs] of [
    [OCTOPUS_CHARS, OCTOPUS_FG, OCTOPUS_BG],
    [OCTOPUS_HALF_CHARS, OCTOPUS_HALF_FG, OCTOPUS_HALF_BG],
  ] as const) {
    assert.equal(chars.length, fgs.length);
    assert.equal(chars.length, bgs.length);
    for (let i = 0; i < chars.length; i++) {
      assert.equal(chars[i]!.length, chars[0]!.length);
      assert.match(fgs[i]!, new RegExp(`^([0-9a-f]{6}|-{6}){${chars[0]!.length}}$`));
      assert.match(bgs[i]!, new RegExp(`^([0-9a-f]{6}|-{6}){${chars[0]!.length}}$`));
    }
  }
  assert.ok(OCTOPUS_CHARS[0]!.length >= 40, 'at least as detailed as Travolta, not the 12-column pixel mascots');
  assert.match(OCTOPUS_CHARS.join(''), /[▀-▟]/);
  assert.doesNotMatch(OCTOPUS_HALF_CHARS.join(''), /[^ ]/);
});
