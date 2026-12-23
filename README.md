# Loadmaster

Loadmaster is a GitHub Copilot plugin that turns repeated tasks into reusable workflows. Track pull requests, coordinate code reviews, or take a feature from idea to implementation. Run a workflow in a standalone chat or a project session.

## Installation

Your Copilot host must support Canvas Extensions and experimental Dynamic Workflows. [Check compatibility](docs/how-to/troubleshoot.md#check-host-compatibility). Pull request monitoring also requires an authenticated GitHub CLI (`gh`).

```bash
copilot plugin marketplace add notthatbreezy/loadmaster
copilot plugin install loadmaster@loadmaster
```

Restart Copilot or reload extensions.

## Getting Started

Ask Copilot to open **Loadmaster Workflows**. Select **Getting Started** → **Start Run…**, enter a topic, then choose **Start Run**. No repository is needed. The run may use Copilot credits.

Read the explanation in chat. Open **Review Gate…** and choose **Approve & Finish**, or enter feedback in **Handoff Note (optional)** and choose **Request Revision**.

## Basic Usage

Choose a built-in workflow or describe a task in plain language. Copilot can draft a reusable workflow in YAML:

```text
Draft a Loadmaster workflow that turns my notes into a checklist.
Pause for my approval or revisions. Show me the workflow without starting it.
```

Inspect the diagram in the canvas to see what Copilot will do and where it needs your approval. Choose **Approve & Save** to keep the workflow for later, or **Approve & Start…** to review the inputs and confirm with **Approve & Start**.

For ongoing work, [watch a pull request](docs/how-to/watch-pr.md). Unchanged checks use no model turns. New commits or comments bring Copilot back to chat to review what changed.

Use **Run History** to follow progress, pause or resume a run, and revisit completed steps.

[Explore six built-in workflows](docs/starters.md) · [Create your own workflow](docs/how-to/create-workflow.md) · [Read the documentation](https://notthatbreezy.github.io/loadmaster/)

[Contributing](CONTRIBUTING.md)
