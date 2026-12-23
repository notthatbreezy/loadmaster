# Tools and controls

Tool names below are registered by Loadmaster in the owning Copilot host.
Use the canvas for visual review and human-only gate confirmation.

| Tool | Input and result |
|---|---|
| `loadmaster_guide` | Returns the v1 authoring guide, schema rules, registered actions, and [plugin diagnostics](custom-actions.md). |
| `loadmaster_validate` | `yaml`; returns diagnostics and capability audit without saving or launching. |
| `loadmaster_propose` | `yaml`, optional `prefillInputs`; stages a validated proposal for human review. |
| `loadmaster_run` | `workflowName`, `inputs`; starts a saved catalog workflow and returns a run ID. |
| `loadmaster_history` | Omit `runId` to list runs; supply it to inspect the trace. |
| `loadmaster_control` | `runId`, `action`; controls an existing run. |
| `loadmaster_complete_stage` | `runId`, current `stageToken`, `outcome`, structured `output`; completes an active task or permitted gate. |
| `loadmaster_portfolio` | `runId`, `action`, action-specific fields; inspects or edits an active portfolio. |
| `loadmaster_review_playbooks` | `action` plus panel/guide fields; retrieves or assembles packaged review and authoring guidance. |

## Run controls

| `action` | Effect |
|---|---|
| `pause` | Pauses a running run. |
| `resume` | Resumes a paused or halted run; pending gates still need a valid completion. |
| `cancel` | Cancels a running run. |
| `stop_schedule` | Disarms recurring waits; the workflow follows its `schedule_stopped` transition. |

Gate tokens identify the current visit. Stale tokens and invalid outcomes are
rejected. Human-only checkpoints reject agent completion; use the canvas.
Task output must satisfy the declared output schema.

## Portfolio management

All operations target one active `pr-portfolio-watch` run.

| `action` | Fields and behavior |
|---|---|
| `inspect` | Returns canonical URLs, owner/routing metadata, intervals, status, retirement reason, cursors, poll/success/error times, error details, next due time, and last event ID. |
| `add` | `targets`, or `prUrl` plus `ownerSessionId`; accepts optional routing, interval, and seed cursor. Canonical URLs deduplicate. |
| `remove` | `prUrl`; removes membership while retaining audit history. |
| `reassign` | `prUrl`, `ownerSessionId`, optional `routingKey` / `clearRoutingKey`; preserves cursors and poll history. |
| `set_interval` | `pollMinutes` and optional `prUrl`; changes one target, or the default when no URL is supplied. |

## Playbook actions

`list` returns the 13 specialists and core rosters. `compose_panel` validates
phase, add-ons, non-Anthropic models, and reasoning effort. `get_playbook`
returns an `assembledBrief` with the specialist, perspective overlay, shared
evidence protocol, and type-driven guidance when applicable.

`list_authoring` and `get_authoring_playbook` are distinct authoring actions
for `scope-doc` and `impl-plan`. Authoring guide IDs are not specialist IDs.

For complete live schemas, inspect the registered tools or
[`src/extension/index.ts`](../../src/extension/index.ts). The launch form and
validation diagnostics remain authoritative for the installed version.
