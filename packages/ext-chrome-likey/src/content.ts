/**
 * Injected into a tab only when you save (`chrome.scripting.executeScript` after a click, shortcut or menu item),
 * never declared as an always-on content script. It publishes two functions on a global of its own (isolated
 * world: the page's scripts cannot see it) which the service worker then calls with a second `executeScript`.
 * Both return JSON-safe data and read nothing from form fields.
 */
import { extractPage, type PageExtraction } from './extract/index.ts';
import { domView } from './extract/view.ts';
import { buildFragmentUrl } from './fragment.ts';

export type SelectionCapture = { text: string; heading?: string; fragmentUrl?: string };

export type LikeyHooks = {
  page(): PageExtraction;
  selection(): SelectionCapture | null;
};

const MAX_HEADINGS = 500;

/** The nearest heading before `node` in document order. */
function headingBefore(node: Node): string | undefined {
  let found: string | undefined;
  const headings = Array.from(document.querySelectorAll('h1, h2, h3, h4, h5, h6')).slice(0, MAX_HEADINGS);
  for (const h of headings) {
    // `h` comes before `node`, or contains it
    if (!(h.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING) && h !== node) continue;
    const text = h.textContent?.replace(/\s+/g, ' ').trim();
    if (text) found = text;
  }
  return found;
}

function readSelection(): SelectionCapture | null {
  const sel = window.getSelection();
  const text = sel?.toString().trim();
  if (!sel || !text || sel.rangeCount === 0) return null;
  // A selection inside a form field is the user's own input, not page content. Chrome reports the field's text
  // with the anchor on the field's parent, so the focused element is checked as well as the anchor.
  const FIELD = 'input, textarea, select, [contenteditable=""], [contenteditable="true"]';
  const anchor = sel.anchorNode instanceof Element ? sel.anchorNode : sel.anchorNode?.parentElement;
  if (anchor?.closest(FIELD) || document.activeElement?.matches(FIELD)) return null;
  const out: SelectionCapture = { text };
  const heading = headingBefore(sel.getRangeAt(0).startContainer);
  if (heading) out.heading = heading;
  const fragmentUrl = buildFragmentUrl(location.href, text);
  if (fragmentUrl) out.fragmentUrl = fragmentUrl;
  return out;
}

const hooks: LikeyHooks = {
  page: () => extractPage(domView(document, location.href)),
  selection: readSelection,
};

(globalThis as { __likey?: LikeyHooks }).__likey = hooks;
