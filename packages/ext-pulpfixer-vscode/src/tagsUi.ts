/**
 * The input behind a Versions row's tag button: label the current version of the stack or a package (for
 * example "stable"), change the label, or remove it. An input box and a quick pick only; the write goes through
 * `VersionsService.setTag`, which validates it against the file just read.
 */
import * as vscode from 'vscode';
import { STACK_TARGET, TAG_MAX, isTarget, parseTag, tagProblem } from './versions.ts';
import type { VersionsFile } from './versions.ts';
import type { VersionsService } from './versionsService.ts';

const TITLE = 'pulpfixer';
const lastSegment = (target: string): string => target.split('/').filter(Boolean).pop() ?? target;

/** The tag of a target as the file has it, if valid. */
export function currentTag(file: VersionsFile, target: string): string | undefined {
	return parseTag((target === STACK_TARGET ? file.stack : file.packages[target]).tag);
}

/** Validation for the input box: the same rule as the ver CLI's `tag`. */
export function validateTagInput(value: string): string | undefined {
	return tagProblem(value);
}

/**
 * Asks for the tag of one target (`stack` or a package path) and writes it. With a tag already set the box starts
 * with it and clearing the text (Enter on an empty box) is refused by the validator; removal is its own choice.
 * Does nothing when cancelled or when the text is the same.
 */
export async function pickTag(service: VersionsService, target: unknown): Promise<void> {
	const file = service.current();
	if (!file || !isTarget(file, target)) {
		return;
	}
	const now = currentTag(file, target);
	const version = (target === STACK_TARGET ? file.stack : file.packages[target]).version;
	const name = target === STACK_TARGET ? 'the stack' : lastSegment(target);
	if (now) {
		const act = await vscode.window.showQuickPick(
			[
				{ label: '$(edit) Change tag...', description: `"${now}"`, act: 'change' as const },
				{ label: '$(trash) Remove tag', description: `Take "${now}" off ${version}`, act: 'remove' as const },
			],
			{ title: `${TITLE}: Tag of ${name} ${version}` },
		);
		if (!act) {
			return;
		}
		if (act.act === 'remove') {
			await service.setTag(target, null);
			return;
		}
	}
	const text = await vscode.window.showInputBox({
		title: `${TITLE}: Tag ${name} ${version}`,
		prompt: `A short label for this version (at most ${TAG_MAX} characters). The next bump of ${name} removes it.`,
		placeHolder: 'stable',
		value: now,
		validateInput: validateTagInput,
	});
	if (text === undefined || text === now) {
		return;
	}
	await service.setTag(target, text);
}

/** The command-palette entry: pick the stack or a package, then tag it. */
export async function pickTagTarget(service: VersionsService): Promise<string | undefined> {
	const file = service.current();
	if (!file) {
		void vscode.window.showInformationMessage('pulpfixer: this repo has no versions.json.');
		return undefined;
	}
	const items = [STACK_TARGET, ...Object.keys(file.packages).sort((a, b) => a.localeCompare(b))].map(target => {
		const entry = target === STACK_TARGET ? file.stack : file.packages[target];
		const tag = currentTag(file, target);
		return { label: target, description: `${entry.version}${tag ? `  [${tag}]` : ''}`, target };
	});
	const picked = await vscode.window.showQuickPick(items, { title: `${TITLE}: Tag a Version`, placeHolder: 'Pick the stack or a package', matchOnDescription: true });
	return picked?.target;
}
