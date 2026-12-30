import { ioAdapterOrigin, ioAdapters } from '@pulpfixer/kit/io';
import { textDetectorOrigin, textDetectors } from '@pulpfixer/kit/text-detector';
import type { Command } from '@pulpfixer/kit/types';
import { err, out } from '@pulpfixer/kit/ui/palette';
import { badge, table, termLine } from '@pulpfixer/kit/ui/text';
import { takeFlag } from '@pulpfixer/kit/util';
import { canUseScreen } from '@pulpfixer/kit/ui/screen';
import { browseCommand } from '../browse/index.js';
import { keyCommand } from './key.js';
import { checkCommand, convertCommand } from './spec.js';

const say = (s: string): void => void process.stderr.write(s + '\n');

function adapters(args: string[]): number {
  const json = takeFlag(args, '--json');
  if (args.length) {
    say(badge.error(`unexpected ${args.join(' ')}`, err()));
    return 2;
  }
  const list = ioAdapters().map((a) => ({
    id: a.id,
    label: a.label,
    read: Boolean(a.source),
    write: Boolean(a.sink),
    origin: ioAdapterOrigin(a.id) ?? 'unknown',
  }));
  if (json) {
    process.stdout.write(JSON.stringify(list, null, 2) + '\n');
    return 0;
  }
  const c = out();
  if (list.length === 0) {
    process.stdout.write(`${c.dim('No IO adapters are registered.')}\n`);
    return 0;
  }
  process.stdout.write(
    table(
      ['adapter', 'what', 'read', 'write', 'from'],
      list.map((a) => [a.id, a.label, a.read ? 'yes' : '-', a.write ? 'yes' : '-', a.origin]),
      c,
    ) + '\n',
  );
  say(`${err().dim('More adapters are plugins:')} ${termLine('pf plugin install io-<name>', err())}${err().dim('. Pipes use them: pf plugin install pipe-<name>')}`);
  return 0;
}

/** `pf io detectors`: the text detectors the `scrub` anonymization rule can use. */
function detectors(args: string[]): number {
  const json = takeFlag(args, '--json');
  if (args.length) {
    say(badge.error(`unexpected ${args.join(' ')}`, err()));
    return 2;
  }
  const list = textDetectors().map((d) => ({ id: d.id, label: d.label, origin: textDetectorOrigin(d.id) ?? 'unknown' }));
  if (json) {
    process.stdout.write(JSON.stringify(list, null, 2) + '\n');
    return 0;
  }
  const c = out();
  if (list.length === 0) {
    process.stdout.write(`${c.dim('No text detectors are registered.')}\n`);
    return 0;
  }
  process.stdout.write(table(['detector', 'what', 'from'], list.map((d) => [d.id, d.label, d.origin]), c) + '\n');
  say(`${err().dim('A policy picks one with')} ${termLine('{ "rule": "scrub", "detector": "<id>" }', err())}${err().dim('. More detectors are plugins:')} ${termLine('pf plugin install io-stella', err())}`);
  return 0;
}

export const ioCommand: Command = {
  name: 'io',
  summary: 'Browse and run pipes, queries and scratches; IO adapters',
  group: 'Tools',
  usage: 'pf io [browse [--json] [--plain] | adapters [--json] | detectors [--json] | key ... | check <spec> | convert <spec> <input>]',
  async run(ctx, args) {
    const rest = [...args];
    const sub = rest[0];
    // In a terminal `pf io` is the browser (everything pf can run); anywhere else it is the adapter list.
    if (!sub && canUseScreen(process.env, [])) return browseCommand(ctx, []);
    if (sub === 'browse') return browseCommand(ctx, rest.slice(1));
    if (!sub || sub === 'adapters' || sub === 'list') {
      if (sub) rest.shift();
      return adapters(rest);
    }
    if (sub === 'detectors') return detectors(rest.slice(1));
    if (sub === 'key') return keyCommand(rest.slice(1));
    if (sub === 'check') return checkCommand(rest.slice(1));
    if (sub === 'convert') return convertCommand(ctx, rest.slice(1));
    say(`${badge.error(`unknown subcommand "${sub}"`, err())}\n  ${err().dim('usage')} ${termLine(ioCommand.usage, err())}`);
    return 2;
  },
};
