/**
 * A global hotkey written as text (`option+space`), parsed into what a macOS helper needs: modifier names and a
 * virtual key code (ANSI layout). Pure. The window switcher (`pf switcher`) uses it; it lives in kit because the
 * suite setting `switcherHotkey` validates with it.
 */

export type HotkeyModifier = 'ctrl' | 'option' | 'shift' | 'cmd';

export interface Hotkey {
  /** In the fixed order ctrl, option, shift, cmd. */
  modifiers: HotkeyModifier[];
  /** The key as written, lowercase (`space`, `k`, `f5`). */
  key: string;
  /** macOS virtual key code (`kVK_*`). */
  keyCode: number;
  /** The normalized text, `option+space`: what is stored. */
  text: string;
}

const MODIFIER_ORDER: HotkeyModifier[] = ['ctrl', 'option', 'shift', 'cmd'];

const MODIFIER_ALIASES: Record<string, HotkeyModifier> = {
  ctrl: 'ctrl',
  control: 'ctrl',
  opt: 'option',
  option: 'option',
  alt: 'option',
  shift: 'shift',
  cmd: 'cmd',
  command: 'cmd',
  meta: 'cmd',
  super: 'cmd',
};

/** Virtual key codes of the keys a hotkey may use (ANSI keyboard). */
export const KEY_CODES: Readonly<Record<string, number>> = {
  a: 0, s: 1, d: 2, f: 3, h: 4, g: 5, z: 6, x: 7, c: 8, v: 9, b: 11, q: 12, w: 13, e: 14, r: 15, y: 16, t: 17,
  '1': 18, '2': 19, '3': 20, '4': 21, '6': 22, '5': 23, '9': 25, '7': 26, '8': 28, '0': 29,
  o: 31, u: 32, i: 34, p: 35, l: 37, j: 38, k: 40, n: 45, m: 46,
  return: 36, tab: 48, space: 49, escape: 53,
  f1: 122, f2: 120, f3: 99, f4: 118, f5: 96, f6: 97, f7: 98, f8: 100, f9: 101, f10: 109, f11: 103, f12: 111,
};

const KEY_ALIASES: Record<string, string> = { enter: 'return', esc: 'escape', spacebar: 'space' };

export const DEFAULT_HOTKEY = 'option+space';

/** Parse `option+space`, `cmd+shift+k`, `ctrl+alt+f5`. At least one modifier and exactly one key. */
export function parseHotkey(raw: string): { hotkey: Hotkey } | { error: string } {
  const parts = raw
    .trim()
    .toLowerCase()
    .split('+')
    .map((p) => p.trim());
  if (parts.length < 2 || parts.some((p) => p === '')) return { error: `"${raw.trim()}" is not a hotkey: write modifiers and a key joined by +, like ${DEFAULT_HOTKEY}` };
  const keyPart = parts[parts.length - 1]!;
  const mods = new Set<HotkeyModifier>();
  for (const p of parts.slice(0, -1)) {
    const m = Object.hasOwn(MODIFIER_ALIASES, p) ? MODIFIER_ALIASES[p] : undefined;
    if (!m) return { error: `"${p}" is not a modifier (ctrl, option, shift, cmd)` };
    mods.add(m);
  }
  const key = Object.hasOwn(KEY_ALIASES, keyPart) ? KEY_ALIASES[keyPart]! : keyPart;
  if (!Object.hasOwn(KEY_CODES, key)) return { error: `"${keyPart}" is not a key a hotkey can use (letters, digits, space, tab, return, escape, f1-f12)` };
  const modifiers = MODIFIER_ORDER.filter((m) => mods.has(m));
  return { hotkey: { modifiers, key, keyCode: KEY_CODES[key]!, text: [...modifiers, key].join('+') } };
}
