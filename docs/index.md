# Loadmaster documentation

![A loadmaster guides a pallet along workflow nodes into a cargo aircraft.](assets/loadmaster.svg)

Loadmaster turns reusable YAML state machines into visually reviewable Copilot
workflows. Start with a small run, then use the guides to operate a watch or
understand the engine behind it.

## Find what you need

| Your goal | Read |
|---|---|
| Install and choose a packaged workflow | [Install and starters](../README.md) |
| Learn by completing a guided first task | [Complete your first run](tutorials/first-run.md) |
| Monitor a PR without posting to GitHub | [Watch a pull request](how-to/watch-pr.md) |
| Coordinate several PR owners | [Manage a PR portfolio](how-to/portfolio.md) |
| Understand session roles and replay | [Execution and session roles](explanation/execution.md) |
| Look up inputs, tools, or data locations | [Starter inputs](reference/inputs.md), [tools](reference/tools.md), [storage](reference/storage.md) |

The four documentation sections follow [Diátaxis](https://diataxis.fr/):
**tutorials** teach through a guided task, **how-to guides** solve a specific
problem, **explanation** develops a mental model, and **reference** describes
contracts and defaults.

## Source and availability

Markdown in this repository is the source of truth. The install-and-starters
page is generated directly from the [README](../README.md); diagrams use its
same Mermaid source. If diagram rendering is unavailable, the written flow
and expandable source remain readable.

The public marketplace and Pages URLs require repository publication. Local
builds prepare files without enabling or publishing either service.
