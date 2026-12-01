/**
 * The picker behind the star of a Versions row: choose how prominent a package is (none, featured, promoted,
 * main). A quick pick only; the write goes through `VersionsService.setFeatureLevel`, which validates it against
 * the file just read.
 */
import * as vscode from 'vscode';
import type { FeatureLevel } from './versions.ts';
import type { VersionsService } from './versionsService.ts';

type Choice = vscode.QuickPickItem & { act: FeatureLevel | null };

const lastSegment = (target: string): string => target.split('/').filter(Boolean).pop() ?? target;

/** The picker's rows for a package at `now`: the same icons as the stars of the list. */
export function featureChoices(now: FeatureLevel | undefined, main: string | undefined): Choice[] {
	const mark = (level: FeatureLevel | null, text: string): string => ((now ?? null) === level ? `${text}  (current)` : text);
	return [
		{ label: '$(star-half) Featured', description: mark('regular', 'First inside its own category'), act: 'regular' },
		{ label: '$(star-full) Promoted', description: mark('promoted', 'In the block under the stack row'), act: 'promoted' },
		{
			label: '$(verified-filled) Main',
			description: mark('main', main && main !== now ? `On top of the list, and the version the card shows (replaces ${main})` : 'On top of the list, and the version the card shows'),
			act: 'main',
		},
		{ label: '', kind: vscode.QuickPickItemKind.Separator, act: null },
		{ label: '$(circle-slash) Not featured', description: mark(null, 'A plain row'), act: null },
	];
}

/** Opens the picker for a package and writes the choice. Does nothing when cancelled or when the level is the same. */
export async function pickFeatureLevel(service: VersionsService, target: unknown): Promise<void> {
	const file = service.current();
	if (!file || typeof target !== 'string' || !Object.prototype.hasOwnProperty.call(file.packages, target)) {
		return;
	}
	const now = file.featured[target];
	const main = Object.keys(file.featured).find(path => file.featured[path] === 'main' && path !== target);
	const picked = await vscode.window.showQuickPick(featureChoices(now, main && lastSegment(main)), {
		title: `Background Tone: Feature ${lastSegment(target)}`,
		placeHolder: 'How prominent should this package be in the Versions list?',
		matchOnDescription: true,
	});
	if (!picked || picked.act === (now ?? null)) {
		return;
	}
	await service.setFeatureLevel(target, picked.act);
}
