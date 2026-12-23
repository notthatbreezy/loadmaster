# Complete your first run

In this tutorial you will learn how a Loadmaster run moves from a Copilot task
to a human checkpoint, request one revision, and finish with an approved result.
Allow a few minutes and some Copilot model credits.

## Before you begin

Install Loadmaster using the [installation instructions](../../README.md#installation).
Use a Copilot host that supports Canvas Extensions and experimental Dynamic
Workflows. You need no repository, GitHub authentication, or additional agents.

## Start the teaching workflow

Ask Copilot:

```text
Open Loadmaster Workflows and launch getting-started with topic
"How a state machine works" and mode "example".
```

In the canvas, inspect the graph and start the run. If Copilot opens the catalog
instead, select **Getting Started** and enter those inputs in **Start Run**.
The run asks your owning session to explain the topic. You should see a short
explanation and one concrete example in chat.

## Request a revision

When **Review Your Explanation** appears, enter:

```text
Use a traffic light as the example.
```

Select **Request Revision**. The run returns to the explanation task, carrying
the previous draft and your fresh note. Read the revised explanation in chat.
You should now see the traffic-light example.

## Approve and inspect

Select **Approve & Finish** on the checkpoint. This is a human-only gate:
Copilot cannot approve it for you.

Open run history and select this run. It should have status `succeeded`, with
your topic, mode, and approved draft in its structured output. The recorded
visits show the explanation, revision loop, and final approval. If the session
reports a blocker, the run fails explicitly; use [troubleshooting](../how-to/troubleshoot.md).

You have completed a task-and-checkpoint cycle. For the underlying model, read
[Execution and session roles](../explanation/execution.md).
