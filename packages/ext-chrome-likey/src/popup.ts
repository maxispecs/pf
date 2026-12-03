import type { OpenSavedRequest, SaveReply, SaveRequest } from './background.ts';
import { openExtensionPage } from './pages.ts';

const status = document.getElementById('status')!;
const buttons = Array.from(document.querySelectorAll('button'));

function show(message: string, ok: boolean): void {
  status.textContent = message;
  status.className = ok ? 'ok' : 'error';
}

async function send<T>(message: SaveRequest | OpenSavedRequest): Promise<T> {
  return (await chrome.runtime.sendMessage(message)) as T;
}

async function save(kind: SaveRequest['kind']): Promise<void> {
  buttons.forEach((b) => (b.disabled = true));
  show('Saving...', true);
  try {
    const reply = await send<SaveReply>({ type: 'save', kind });
    show(reply.message, reply.ok);
    if (reply.ok) setTimeout(() => window.close(), 700);
  } catch (e) {
    show(`Could not save: ${e instanceof Error ? e.message : String(e)}`, false);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}

document.getElementById('save-page')!.addEventListener('click', () => void save('page'));
document.getElementById('save-selection')!.addEventListener('click', () => void save('selection'));
document.getElementById('open-saved')!.addEventListener('click', () => {
  void send({ type: 'open-saved' }).then(() => window.close());
});
document.getElementById('open-settings')!.addEventListener('click', () => {
  openExtensionPage('options.html').then(
    () => window.close(),
    (e: unknown) => show(`Could not open settings: ${e instanceof Error ? e.message : String(e)}`, false),
  );
});
