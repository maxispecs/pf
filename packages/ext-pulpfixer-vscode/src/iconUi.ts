/**
 * The picker behind "Choose repo icon": every glyph of the bundled codicon font (read from the same stylesheet the
 * webviews load, so a name offered here always draws), searchable by name and alias. A quick pick only; the caller
 * writes the choice through `updateBgTone`, whose sanitizer checks the name again.
 */
import * as vscode from 'vscode';
import { CodiconChoice, normalizeIcon, parseCodicons } from './icon.ts';

type Choice = vscode.QuickPickItem & { name: string };

let cached: CodiconChoice[] | undefined;

/** The glyphs of the bundled font, read once. */
export async function codicons(extensionUri: vscode.Uri): Promise<CodiconChoice[]> {
	if (!cached) {
		const bytes = await vscode.workspace.fs.readFile(vscode.Uri.joinPath(extensionUri, 'media', 'codicon.css'));
		cached = parseCodicons(Buffer.from(bytes).toString('utf8'));
	}
	return cached;
}

/** The picker's rows: no icon first, then the glyphs, the current one marked and listed right after. */
export function iconChoices(all: CodiconChoice[], current: string): Choice[] {
	const row = (c: CodiconChoice): Choice => ({
		label: `$(${c.name}) ${c.name}`,
		description: [...(c.name === current || c.aliases.includes(current) ? ['current'] : []), ...c.aliases].join(', '),
		name: c.name,
	});
	const currentRow = all.filter(c => c.name === current || c.aliases.includes(current)).map(row);
	return [
		{ label: '$(circle-slash) No icon', description: "Show the first letter of the repo's name", name: '' },
		...(currentRow.length ? [{ label: 'Current', kind: vscode.QuickPickItemKind.Separator, name: '' } as Choice, ...currentRow] : []),
		{ label: 'All icons', kind: vscode.QuickPickItemKind.Separator, name: '' },
		...all.map(row),
	];
}

/** Opens the picker. Returns the chosen name, '' for "no icon", or undefined when cancelled. */
export async function pickIcon(extensionUri: vscode.Uri, current: string): Promise<string | undefined> {
	let all: CodiconChoice[];
	try {
		all = await codicons(extensionUri);
	} catch {
		all = [];
	}
	if (all.length === 0) {
		// The stylesheet is missing: let the user type a name instead of showing an empty list.
		const typed = await vscode.window.showInputBox({
			title: 'pulpfixer: Repo Icon',
			prompt: 'A codicon name, e.g. rocket or database (the list of icons could not be read)',
			value: current,
			validateInput: value => (value.trim() === '' || normalizeIcon(value) ? undefined : 'Use lowercase letters, digits and dashes.'),
		});
		return typed === undefined ? undefined : normalizeIcon(typed);
	}
	const picked = await vscode.window.showQuickPick(iconChoices(all, current), {
		title: 'pulpfixer: Repo Icon',
		placeHolder: 'Shown instead of a logo image until you choose one. Type to search.',
		matchOnDescription: true,
	});
	return picked && picked.kind !== vscode.QuickPickItemKind.Separator ? picked.name : undefined;
}
