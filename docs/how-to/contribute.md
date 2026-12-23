# Build and package

Use this guide to change Loadmaster source or regenerate its checked-in
marketplace runtime. You need Node.js 22+ and an approved dependency feed.
The host supplies the extension SDK; no SDK npm dependency is installed.

## Build and check

From a clean checkout, using your existing approved feed:

```bash
npm ci
npm run build
npm run typecheck
npm test -- --maxWorkers=2
npm run package:stage
npm run package:check
npm run test:packaged
```

`build` writes ignored `dist/canvas/` using Vite and `dist/extension.mjs` using
esbuild, with the host SDK external. `typecheck` discovers host SDK declarations;
use `COPILOT_SDK_PATH` if your host is installed elsewhere.

`package:stage` rebuilds and replaces generated `extensions/loadmaster/` assets:
extension, canvas, six seeds, both playbook sets, and third-party notices.
`package:check` rebuilds and compares every byte and filename, rejecting stale
or extra files. Release text uses LF line endings across platforms.

`test:packaged` registers the packaged entrypoint through an isolated mock SDK
transport and checks eager registration and six seeds. It makes no real model
or session call; live host compatibility requires a separate check.

## Optional contributor install

`npm run install:user` rebuilds into the contributor's user extension directory.
It replaces bundled paths, so back up edited bundled files first. Disable any
marketplace copy before reloading; enable only one provider.
For isolated testing use a temporary `COPILOT_HOME`, leaving personal settings
and data untouched. This command is not needed for a marketplace install.

Never package a live Copilot data directory. Review the staged diff and notices
before committing. Follow [docs preview](docs-site.md) for documentation-only
changes; the docs build is independent of the app build.
