# Likey

> **Moved.** Likey now lives in its own repository and is published as `@pf-ext/ext-chrome-likey`. This package says so in its `package.json` (`pf.chromeExtension.replacedBy`): `pf update` registers the new package as the custom Chrome extension `likey` (same staged folder, so Chrome only needs a reload; `pf suite ext remove likey` undoes it). This copy is kept so older pf versions still stage a working build.

A Chrome extension (Manifest V3) that saves a whole page (a product, an article, a service) or a text selection with where it came from, and lists what you saved, newest first. Local to your Chrome profile by default; **Settings > Also save to pf** also writes every save to `~/.pf/likey` (one place for all profiles, through a native messaging helper `pf suite enable likey` registers; read with `pf likey`). No runtime dependencies.

```bash
pnpm build        # from the repo root, or: node scripts/build.mjs
```

Open `chrome://extensions`, turn on Developer mode, **Load unpacked**, pick `dist/extension`.

- Save: the toolbar button (selected text if any, else the page; no popup), right-click menu (**Likey: save page**, **Likey: save selection**), or `Alt+Shift+L` / `Alt+Shift+K`.
- See: right-click the toolbar icon > **Open saved**, or `Alt+Shift+O`.
- Presets (`src/extract/presets/`) read more from pages they recognize; add one file and a line in `presets/index.ts`.

Full documentation: `packages/docs/content/plugins/likey.mdx`.
