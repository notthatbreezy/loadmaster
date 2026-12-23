# Preview and publish docs

Use this guide to build the documentation locally or enable GitHub Pages after
the public repository is ready. A docs build does not install Loadmaster, run
its workflows, or publish anything.

## Build locally

Use Python 3.11+ and a virtual environment with the pinned docs requirement:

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
Open the URL printed by `serve`. Stop it with Ctrl+C when finished.
For a project-prefix preview, serve the directory containing the generated
`loadmaster/` output and visit `/loadmaster/`:

```powershell
.\.venv-docs\Scripts\python.exe -m mkdocs build --strict --site-dir preview\loadmaster
.\.venv-docs\Scripts\python.exe -m http.server 8000 --directory preview
```

Visit `http://localhost:8000/loadmaster/`. Do not commit `site/`, preview output,
or virtual environments.

## Enable Pages once

After publication, a repository administrator selects **Settings > Pages >
Build and deployment > Source > GitHub Actions**. The committed workflow
builds docs on `main` changes or manual dispatch, uploads only the static docs
artifact, and deploys through the standard Pages environment.

The build job has read-only repository access. Only the deployment job has
`pages: write` and `id-token: write`. No repository settings are changed by the
workflow. Do not enable or dispatch it until publication is authorized.

The configured URL is `https://notthatbreezy.github.io/loadmaster/`.
If repository ownership or name changes, update `site_url` and `repo_url`.
Relative navigation and assets support the project prefix and nested pages.

## Edit one source

Edit the README for installation and six starter summaries. The MkDocs hook
exposes it as `starters.md` at build time; that file is never maintained by hand.
Edit `docs/` Markdown for the four reader needs. Links to the README and source
files remain valid in GitHub and are adapted at build time for Pages.

`check-docs.py` verifies local rendered links/assets, fragment targets, six
canonical Mermaid blocks, and accidental private-path markers. Review prose
against the shipped YAML and commands as well.

Mermaid loads from a version-pinned CDN. Each diagram has adjacent written
context and expandable original source. With JavaScript disabled or CDN
unavailable, that source stays visible. No generated HTML is committed.
