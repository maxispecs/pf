export const MAX_LINE_LENGTH = 2000;

/**
 * Make one line safe to draw: color codes stay, every other escape sequence (cursor moves, screen
 * clears, window titles) and control character goes, and a carriage-return rewrite keeps its last text.
 */
export function cleanLogLine(s: string): string {
  let t = String(s);
  // eslint-disable-next-line no-control-regex
  t = t.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?/g, '');
  const parts = t.split('\r').filter((p) => p !== '');
  t = parts.length ? parts[parts.length - 1]! : '';
  // eslint-disable-next-line no-control-regex
  t = t.replace(/\x1b\[[0-9;?]*[@-ln-~]/g, '');
  // eslint-disable-next-line no-control-regex
  t = t.replace(/\x1b(?!\[[0-9;]*m)/g, '');
  t = t.replace(/\t/g, '    ');
  // eslint-disable-next-line no-control-regex
  t = t.replace(/[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f-\x9f]/g, '');
  return t.length > MAX_LINE_LENGTH ? `${t.slice(0, MAX_LINE_LENGTH)}…` : t;
}
