# Complete your first run

In this tutorial you will learn how a Loadmaster run moves from a Copilot task
to a human checkpoint, request one revision, and finish with an approved result.
Allow a few minutes and some Copilot model credits.

## Before you begin

Install Loadmaster using the [installation instructions](../../README.md#installation).
Use a Copilot host that supports Canvas Extensions and experimental Dynamic
Workflows. You need no repository, GitHub authentication, or additional agents.

## Start the teaching workflow

Ask Copilot to open **Loadmaster Workflows**. In the **Workflow** tab,
select **Getting Started** and inspect the diagram. Choose **Start Run…**
to open the form.

Leave **Topic to Learn** set to `How a state machine works` and **Teaching
Format** set to `example`. Choose **Start Run**. Read the short explanation
and concrete example that Copilot posts in chat.

## Request a revision

In **Run History**, open **Review Gate…** for this run. Under
**Review Your Explanation**, enter this feedback in **Handoff Note (optional)**:

```text
Use a traffic light as the example.
```

Select **Request Revision**. The run returns to the explanation task, carrying
the previous draft and your fresh note. Read the revised explanation in chat.
You should now see the traffic-light example.

## Approve and inspect

Open **Review Gate…** again and select **Approve & Finish**. This is a human-only gate:
Copilot cannot approve it for you.

Select the completed run in **Run History**. It should have status `succeeded`, with
your topic, mode, and approved draft in its structured output. The recorded
visits show the explanation, revision loop, and final approval. If the session
reports a blocker, the run fails explicitly; use [troubleshooting](../how-to/troubleshoot.md).

You have completed a task-and-checkpoint cycle. For the underlying model, read
[Execution and session roles](../explanation/execution.md).
