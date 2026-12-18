/**
 * Defaults for the repo's actions (what `pf actions` lists and an editor shows as buttons): a codicon and
 * whether the action is featured. A repo overrides both in `pulpfixer.json` (`actions`, or `icon` / `featured`
 * on a custom command). Pure data.
 */
export interface ActionMeta {
  icon: string;
  featured: boolean;
  /**
   * When the button shows (all must hold; see `ACTION_CONDITIONS` in kit): `changes`, `unpushed`,
   * `pfBehind`. Missing means always. A repo overrides it with `when` in `pulpfixer.json`.
   */
  when?: string[];
}

const DEFAULTS: Record<string, ActionMeta> = {
  dev: { icon: 'play', featured: false },
  build: { icon: 'package', featured: false },
  test: { icon: 'beaker', featured: false },
  lint: { icon: 'checklist', featured: false },
  install: { icon: 'desktop-download', featured: false },
  doc: { icon: 'book', featured: true },
  deploy: { icon: 'rocket', featured: true },
  'deploy:staging': { icon: 'rocket', featured: true },
  'deploy:production': { icon: 'cloud', featured: true },
  'publish:staging': { icon: 'cloud-upload', featured: true },
  tools: { icon: 'tools', featured: false },
  'git:push': { icon: 'repo-push', featured: true, when: ['unpushed'] },
  'repo:commit': { icon: 'git-commit', featured: false, when: ['changes'] },
  // The pulpfixer checkout's dev cycle (`pf c`); that repo features it in its own pulpfixer.json.
  cycle: { icon: 'sync', featured: false, when: ['pfBehind'] },
  agent: { icon: 'sparkle', featured: false },
  troubleshoot: { icon: 'bug', featured: false },
  'git:status': { icon: 'source-control', featured: false },
  repo: { icon: 'repo', featured: false },
  update: { icon: 'cloud-download', featured: false },
  ver: { icon: 'tag', featured: false },
  versions: { icon: 'versions', featured: false },
  doctor: { icon: 'pulse', featured: false },
};

/**
 * pf's own commands that make sense as a button in any repo, whether or not the repo defines anything for
 * them. They are listed after the actions adapted from the repo (a repo's own action or custom command with
 * the same id wins), never featured unless `pulpfixer.json` says so, and shown on the settings page so a
 * button is one tick away. `git` ones need the repo to be under git.
 */
export interface ExtraAction {
  id: string;
  argv: string[];
  summary: string;
  group: string;
  /** Only offered in a repo that has its own `.git`. */
  needsGit?: boolean;
}

export const EXTRA_ACTIONS: ExtraAction[] = [
  { id: 'git:push', argv: ['git', 'push'], summary: 'Push to the primary remote and the backup remotes set up here', group: 'Develop', needsGit: true },
  { id: 'git:status', argv: ['git', 'status'], summary: 'Show the git remotes, primary and backups', group: 'Develop', needsGit: true },
  { id: 'agent', argv: ['agent'], summary: 'Open the coding agent', group: 'Agent' },
  { id: 'troubleshoot', argv: ['troubleshoot'], summary: 'Troubleshoot with the agent and AWS', group: 'Agent' },
  { id: 'repo', argv: ['repo'], summary: 'Hook pf tools into this repo or update them', group: 'Tools' },
  { id: 'ver', argv: ['ver'], summary: 'List versions and bump them', group: 'Tools' },
  { id: 'versions', argv: ['versions'], summary: 'List versions of pf, plugins, skills and extensions installed here', group: 'Tools' },
  { id: 'doctor', argv: ['doctor'], summary: 'Check this machine and repo for problems', group: 'Tools' },
  { id: 'update', argv: ['update'], summary: 'Update pf, its plugins and skills', group: 'Tools' },
];

/** Fallback for an id with no entry: `install:<target>` shares the install look, anything else is a plain command. */
export function defaultMeta(id: string): ActionMeta {
  return DEFAULTS[id] ?? (id.startsWith('install:') ? DEFAULTS.install! : { icon: 'terminal', featured: false });
}
