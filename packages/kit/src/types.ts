import type { Context } from './context.js';

export const GROUPS = ['Agent', 'Develop', 'Build & check', 'Docs & deploy', 'AWS', 'Security', 'Tools', 'Help'] as const;
export type Group = (typeof GROUPS)[number];

export interface Command {
  name: string;
  summary: string;
  group: Group;
  usage: string;
  /** Hidden from lists and menus (still runnable). */
  hidden?: boolean;
  run(ctx: Context, args: string[]): Promise<number>;
}

/** One selectable line in a menu or the static list. */
export interface Entry {
  name: string;
  summary: string;
  group: string;
  /** Where the entry comes from: pf itself, the repo (its helpers and commands) or a scratch action. Unset: pf. */
  origin?: 'pf' | 'repo' | 'scratch';
  /** For a scratch action: `script`, `pipes`, `queries` or `pipes+queries`. */
  kind?: string;
  /** What running it does, e.g. the resolved command. */
  detail?: string;
  /** Drawn one step in, under the entries before it (pf's built-in actions for a repo, after the repo's own). */
  indent?: boolean;
  /** The command line that does the same thing, when it is not `pf <name>`. */
  cli?: string;
  /** Stable id of an action adapted from the repo (`dev`, `deploy:staging`, a custom command's name). `pf actions` lists these. */
  id?: string;
  /** The pf arguments that run it, e.g. `['deploy', 'staging']` (`pf deploy staging`). */
  argv?: string[];
  /** Codicon name for a button (`rocket`). */
  icon?: string;
  /** Shown as a button in editors by default (before the repo's `actions` overrides). */
  featured?: boolean;
  /** Conditions that must all hold for the button to show (see `ACTION_CONDITIONS` in config.ts); missing or empty: always. */
  when?: string[];
  run: () => Promise<number>;
}
