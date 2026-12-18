# pulpfixer Chrome bridge

A Chrome extension (Manifest V3) that lets pf list your Chrome windows and tabs, bring one to the front and pin a tab, **without macOS Automation**. It is what `pf chrome` and the switcher's Chrome category use when it is loaded; without it they fall back to AppleScript.

How it works: the extension opens a native messaging port to a helper `pf suite enable chrome` registers (`com.pulpfixer.chrome`). The helper listens on a local Unix socket (`~/.pf/chrome/bridge/run/`, folder 0700, socket 0600) and relays pf's requests (`list`, `focus`) to the extension. Nothing runs on a page, no host permission is asked, and only ids, titles and addresses go to a program on this computer.

```bash
pnpm build        # from the repo root, or: node scripts/build.mjs
```

`pf suite enable chrome` stages `dist/extension` in `~/.pf/chrome/bridge/extension`; open `chrome://extensions`, turn on Developer mode, **Load unpacked**, pick that folder. Do it once per Chrome profile whose windows you want to see.

Documentation: `packages/docs/content/plugins/chrome.mdx`.
