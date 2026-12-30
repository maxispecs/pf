# @pulpfixer/app-pulpfixer

The pulpfixer desktop app: the menu bar service (process `pulpfixer`, bundle id `com.pulpfixer.service`) and its Settings window.

This package is a **shell**: it gives the app a version of its own in `versions.json` (`pnpm ver`), nothing else yet. It is private (never published, not in `scripts/release.mjs` or `scripts/build.mjs`) and has no code. The Swift sources, icons and the install / update logic still live in `@pulpfixer/plugin-system` (`assets/service/`, `src/service/`).

Moving the sources here later means: move `assets/service/` and point `serviceSourceDir()` in `plugin-system/src/service/install.ts` at this package, add the package to `scripts/release.mjs` (`ORDER`) and the core dependencies, and make `binaryStamp` read the version from here.
