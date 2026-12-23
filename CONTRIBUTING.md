# Contributing to Loadmaster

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
extension, canvas, six seeds, both playbook sets, third-party notices,
action administration CLI, public action contract, optional Git example,
and the custom action and Git watch guides. Edit those guides in `docs/`
and regenerate their packaged copies with `package:stage`.
`package:check` rebuilds and compares every byte and filename, rejecting stale
or extra files. Release text uses LF line endings across platforms.

`test:packaged` registers the packaged entrypoint through an isolated mock SDK
transport and checks eager registration, six seeds, and the Git example's
install, approval, and revocation in a temporary home. It makes no real model
or session call; live host compatibility requires a separate check.

## Optional contributor install

`npm run install:user` rebuilds into the contributor's user extension directory.
It replaces bundled paths, so back up edited bundled files first. Disable any
marketplace copy before reloading; enable only one provider.
For isolated testing use a temporary `COPILOT_HOME`, leaving personal settings
and data untouched. This command is not needed for a marketplace install.

Never package a live Copilot data directory. Review the staged diff and notices
before committing. Loadmaster's own open-source license and copyright header
remain pending publication review; resolve them before release. Local
preparation does not publish the repository or make its marketplace commands
available.

## Maintain documentation

The README owns installation. `scripts/docs-hooks.py` includes it as the site's
`install.md` at build time. Edit [built-in workflows](docs/starters.md) for
the six summaries, prompts, and diagrams. Do not commit generated HTML.
Keep source links valid in GitHub and the generated site.

Organize `docs/` around [Diátaxis](https://diataxis.fr/):
tutorials teach through a guided first task; how-to guides solve specific
problems; explanation develops a mental model; reference describes contracts.
When code, YAML, inputs, controls, or permissions change, update the matching
reader-facing page and any affected README summary in the same change.
Check defaults and terminology against the shipped source.

Keep documentation methodology, generation details, verification logs, staging
status, publication plans, and contributor housekeeping in this file.
Reader-facing prose should explain the product and help people use it.
Preserve prerequisites, support limits, safety, and precise instructions.

Check bundled licenses in [third-party notices](THIRD_PARTY_NOTICES.md).

## Preview documentation

The docs build is independent of the app build. Use Python 3.11+:

```bash
python -m venv .venv-docs
```

On Windows:

```powershell
.\.venv-docs\Scripts\python.exe -m pip install -r requirements-docs.txt
.\.venv-docs\Scripts\python.exe -m mkdocs build --strict
.\.venv-docs\Scripts\python.exe scripts\check-docs.py
.\.venv-docs\Scripts\python.exe -m mkdocs serve
```

On macOS or Linux, use `.venv-docs/bin/python` for those commands.
Open the URL printed by `serve`; stop with Ctrl+C.
To exercise the project prefix and nested links:

```powershell
.\.venv-docs\Scripts\python.exe -m mkdocs build --strict --site-dir preview\loadmaster
.\.venv-docs\Scripts\python.exe -m http.server 8000 --directory preview
```

Visit `http://localhost:8000/loadmaster/`. Do not commit `site/`, preview output,
or virtual environments. `check-docs.py` checks repository and rendered
links/assets/fragments, six canonical diagrams, private-path markers, and
reader-facing editorial regressions. Also inspect desktop/mobile navigation,
diagram scrolling, and light/dark rendering.

Mermaid uses a pinned CDN URL. Retain adjacent written context and expandable
source; JavaScript-disabled and CDN-unavailable readers must still have the
description and source. Contributor guidance stays outside `docs/` and Pages.

## Enable GitHub Pages

After authorized repository publication, an administrator selects
**Settings > Pages > Build and deployment > Source > GitHub Actions** once.
The docs workflow builds on `main` changes or manual dispatch, uploads only
static docs, and deploys through the Pages environment.
The build job has read-only repository access; only deployment has
`pages: write` and `id-token: write`. The workflow changes no repository settings.
Do not enable or dispatch it until publication is authorized.

`site_url` is `https://notthatbreezy.github.io/loadmaster/`; update it and
`repo_url` if ownership or the repository name changes.
Local validation does not verify hosted Actions, Pages deployment, or live
Copilot execution.
