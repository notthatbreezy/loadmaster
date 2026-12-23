# Loadmaster

**Loadmaster** is a repository-independent GitHub Copilot marketplace plugin with a visual canvas and reusable YAML state-machine workflow engine. It uses the host-provided Copilot extension SDK's experimental Dynamic Workflows (`defineWorkflow`) and React Flow (`@xyflow/react`).

Define typed, reusable state machines in YAML once, run them in any compatible Copilot session (chat or project, GitHub or GitHub Enterprise Cloud, or completely repo-free), review agent-authored proposals visually before saving or launching, and replay full session run history with folded polling waterfalls.

## Install

In a compatible Copilot host, run:

```bash
copilot plugin marketplace add notthatbreezy/loadmaster
copilot plugin install loadmaster@loadmaster
```

Restart Copilot or reload extensions, then ask it to open **Loadmaster Workflows** and select **Getting Started**. No npm build or environment variables are needed. The marketplace carries a ready-to-run runtime in `extensions/loadmaster/`. These public commands become usable once this repository is published; local preparation alone does not publish it.

Update with `copilot plugin update loadmaster@loadmaster`, then restart/reload. Uninstall with `copilot plugin uninstall loadmaster@loadmaster`. Editable workflows and saved Loadmaster data stay outside the plugin installation and survive updates and uninstall.

## Try Getting Started

After installing Loadmaster, ask Copilot to open **Loadmaster Workflows**, select **Getting Started**, and start a run. Use the default topic, "How a state machine works", or enter your own; choose `brief` for a few sentences or `example` for an explanation with a concrete example.

The workflow asks your owning Copilot session to show the explanation in chat, then pauses at a human-only checkpoint. Read the explanation in chat and select **Approve & Finish**, or enter a fresh feedback note and select **Request Revision**. Each revision carries your topic, teaching format, previous draft, and current feedback to Copilot. An empty note requests another draft without repeating earlier feedback. The approved explanation is returned as the run's structured result; a reported blocker ends the run as failed.

This sample uses your session's active Copilot model and may consume model credits. It requires a compatible Copilot host and Loadmaster; it needs no repository, GitHub CLI authentication, external APIs, code edits, or additional agents.

## Installation

Your Copilot host must support **Canvas Extensions** and **experimental Dynamic Workflows**. PR watchers also need authenticated `gh` for the PR's host. See [compatibility, trust, and cost](docs/explanation/trust.md).

For the **ZIP fallback**, extract the release so `loadmaster/` sits at `~/.copilot/extensions/loadmaster/` (or `$COPILOT_HOME/extensions/loadmaster/`). Check for `extension.mjs`, `canvas/`, `workflow-seeds/`, `playbooks/`, and `THIRD_PARTY_NOTICES.md`. Disable/uninstall any marketplace copy to avoid duplicate providers, then reload extensions.

Contributor builds and packaging are covered in [Build and package](docs/how-to/contribute.md).

## Basic Usage

Ask Copilot to open **Loadmaster Workflows**. Inspect a graph, choose **Start Run**, and review the generated input form. For custom workflows, ask Copilot to validate and propose YAML for **Approve & Save** or **Approve & Launch**. History shows recorded visits; controls pause, resume, cancel, or stop a schedule.

The six packaged workflows below seed an editable catalog. Prompts use illustrative PR URLs; replace them before launching. Watch examples request observation only. Lifecycle preparation grants no permission to edit or publish. See [tools and controls](docs/reference/tools.md) for details.

### Getting Started

[`getting-started.yaml`](workflows/getting-started.yaml) teaches a topic and loops through human feedback, as described above.

```text
Launch getting-started with topic "How a state machine works" and mode "example".
```

Choose a format, read the explanation, then approve or revise it.

```mermaid
flowchart LR
  A[Choose format] --> B[Explain in chat] --> C{Human review}
  C -->|Revise| B
  C -->|Approve| D[Finish]
```

### Session Wake

[`session-wake.yaml`](workflows/session-wake.yaml) is a reusable helper that delivers upstream context to the owning session and returns a receipt.

```text
Propose a workflow composing session-wake@1 with supplied PR context and a
report-only promptTemplate. Validate it and show the graph; do not launch it.
```

Render a prompt, deliver it through the durable outbox, and return success or failure.

```mermaid
flowchart LR
  A[Upstream context] --> B[Render and deliver prompt]
  B -->|Receipt| C[Return cursor]
  B -->|Error| D[Fail]
```

### PR Review Watch

[`pr-review-watch.yaml`](workflows/pr-review-watch.yaml) captures a baseline and wakes its owning session when commits or discussion change. The default interval is 30 minutes.

```text
Launch pr-review-watch for https://github.com/example-org/example-repo/pull/42.
Report changes here only; do not write to GitHub.
```

Quiet reads wait; updates wake the session; merge or closure ends the watch.

```mermaid
flowchart LR
  A[Poll PR] -->|Unchanged| B[Wait]
  B --> A
  A -->|Updated| C[Wake owner] --> B
  A -->|Closed or merged| D[Notify and finish]
```

### PR Reviewer Watch

[`pr-reviewer-watch.yaml`](workflows/pr-reviewer-watch.yaml) performs an initial verification pass, then monitors at 30-minute intervals. `authority: report_only` is the default; writes require `act` **and** current explicit authorization.

```text
Launch pr-reviewer-watch for https://github.com/example-org/example-repo/pull/42
with authority "report_only". Verify findings here without GitHub writes.
```

Verify immediately, re-verify on change, and keep watching after approval.

```mermaid
flowchart LR
  A[Initial verification] --> B[Wait and poll]
  B -->|Updated| C[Wake reviewer] --> B
  B -->|Unchanged| B
  B -->|Closed or merged| D[Notify and finish]
```

### Multi-PR Portfolio Watch

[`pr-portfolio-watch.yaml`](workflows/pr-portfolio-watch.yaml) monitors several PRs in one coordinator run with trusted owner-session routing. Defaults: five-minute intervals, three concurrent reads, optional signals off.

```text
Prepare pr-portfolio-watch for my supplied PR URLs and confirmed owner session
IDs. Keep signals off and route reports only. Show inputs before launching.
```

Poll due targets, route changes, retire closed PRs, and finish when empty by default.

```mermaid
flowchart LR
  A[Poll due targets] -->|Changes| B[Wake coordinator]
  B --> C{Targets remain?}
  A -->|Quiet| D[Wait until due] --> A
  C -->|Yes| D
  C -->|No| E[Finish]
```

### Agent Implementation Lifecycle

[`dev-feature-lifecycle.yaml`](workflows/dev-feature-lifecycle.yaml) coordinates scope, planning, implementation, specialist review, and PR feedback. Publication and every PR update require human confirmation.

```text
Prepare dev-feature-lifecycle for a roughIdea: "Improve the help text".
Choose available reviewModels and Markdown reports. Keep all human gates.
Show proposed inputs only; do not launch, edit code, or publish.
```

**Abbreviated default path:** the full workflow has alternate entry modes, review/remediation loops, escalation, and optional portfolio monitoring.

```mermaid
flowchart TB
  A[Scope and approval] --> B[Plan and review]
  B --> C[Implement and review] --> D{Human publication gate}
  D --> E[Open PR and monitor]
  E -->|Feedback| F[Review fix and human update gate] --> E
  E -->|Merged or closed| G[Finish]
```

## Documentation

Start with the [documentation index](docs/index.md): a guided tutorial, goal-oriented how-to guides, conceptual explanations, and detailed reference. All pages are canonical Markdown; the Pages build includes this README directly. [Preview and enable Pages](docs/how-to/docs-site.md) after publication.

Third-party runtime licenses are in [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md). Loadmaster's own open-source license and copyright header are pending publication review.
