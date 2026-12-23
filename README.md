# Loadmaster

Loadmaster is a GitHub Copilot plugin that turns repeated tasks into reusable workflows. Track pull requests, coordinate code reviews, or take a feature from idea to implementation. Preview the steps in a diagram, follow progress, and see where Copilot pauses for your approval.

## Installation

Your Copilot host must support Canvas Extensions and experimental Dynamic Workflows. Pull request monitoring also requires an authenticated GitHub CLI (`gh`).

```bash
copilot plugin marketplace add notthatbreezy/loadmaster
copilot plugin install loadmaster@loadmaster
```

Restart Copilot or reload extensions.

## Getting Started

Ask Copilot to open **Loadmaster Workflows**. Select **Getting Started**, enter a topic, and choose **Start Run**. Read the explanation in chat, then **Request Revision** or **Approve & Finish**. No repository is needed. The run may use Copilot credits.

[Explore six built-in workflows](docs/starters.md) · [Read the documentation](docs/index.md)

[Contributing](CONTRIBUTING.md)
