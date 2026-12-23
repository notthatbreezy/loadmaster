import { BUILTIN_ACTION_SPECS } from "../definition/builtin-actions.js";

function renderBuiltinActionsSection(): string {
  return BUILTIN_ACTION_SPECS.map((spec) => {
    const props = (spec.inputSchema.properties ?? {}) as Record<string, unknown>;
    const required = new Set(
      Array.isArray(spec.inputSchema.required) ? (spec.inputSchema.required as string[]) : [],
    );
    const inputList = Object.keys(props);
    const inputsRendered =
      inputList.length > 0
        ? inputList.map((k) => `\`${k}${required.has(k) ? "" : "?"}\``).join(", ")
        : "(any JSON object)";
    return `- \`${spec.name}\`: ${spec.description}\n  - Inputs: ${inputsRendered}.\n  - Outcomes: ${spec.outcomes.map((o) => `\`${o}\``).join(", ")}.`;
  }).join("\n");
}

export const LOADMASTER_AUTHORING_GUIDE = `# Loadmaster YAML State Machine Authoring Guide (v1)

Loadmaster workflows are declarative, reusable YAML state machines executed durably on Copilot Dynamic Workflows (\`loadmaster-run\`). They are repo-independent and work in any Copilot session (chat or project). PR workflows support \`github.com\` and valid \`<tenant>.ghe.com\` hosts with no configuration. Optional \`LOADMASTER_ALLOWED_GH_HOSTS\` replaces this policy with exact hostnames for custom or restricted environments.

## Required Top-Level Shape

\`\`\`yaml
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: my-workflow           # lowercase kebab-case [a-z0-9][a-z0-9_-]{0,63}
  version: "1.0.0"            # semantic version string (e.g. "1.0.0")
  title: Human-readable title
  description: What this workflow does
imports:                      # optional reusable submachines (alias: name@version)
  notify: session-wake@1.0.0
inputs:
  schema:                     # JSON Schema (Draft-07, validated via Ajv)
    type: object
    required: [prUrl]
    additionalProperties: false
    properties:
      prUrl:
        type: string
        format: uri
        description: Canonical GitHub or GHE PR URL
initial: first_state
states:
  first_state: ...
\`\`\`

## Closed v1 / v1.1 State Types (8)

All states support optional \`title\`, \`description\`, \`stage: { id, label?, category?: "agent" | "sot_review" | "human_gate" | "watch" | "action" }\`, \`metadata\`, \`maxVisits\`, \`inputSchema\`, and \`outputSchema\`.

1. \`action\` — runs a built-in or explicitly installed/trusted executable action (zero LLM turns in the engine).
   - Fields: \`action\`, \`with\` (bindings), \`transitions\` (outcomes must belong to the action's declared outcome set).
2. \`decision\` — deterministic branching using declarative predicates (zero LLM turns).
   - Fields: \`cases: [{ when: <Condition | Condition[]>, outcome: <name> }]\`, \`defaultOutcome\`, \`transitions\`.
   - Condition object: \`{ path: "/input/field", op: "eq", value: "expected" }\` (supported \`op\`: \`eq\`, \`neq\`, \`gt\`, \`gte\`, \`lt\`, \`lte\`, \`in\`, \`exists\`, \`truthy\`, \`falsy\`).
3. \`wait\` — cooperative interval (\`seconds\` or \`minutes\`) or 5-field \`cron\` + IANA \`timezone\` sleep with live countdown and \`schedule_stopped\` exit.
   - Fields: \`seconds\` OR \`minutes\` OR \`cron\` (plus optional \`timezone\`), optional \`input\`, \`transitions: { elapsed, schedule_stopped? }\`.
4. \`checkpoint\` — durable human review / approval gate (\`ctx.pause\`).
   - Fields: optional \`prompt\`, optional \`instructions\`, optional \`humanOnly\` (\`boolean\`, when \`true\` rejects agent completion and requires direct user confirmation), optional \`options: { [outcome]: { label, description?, style?: "primary" | "secondary" | "danger" } }\`, \`transitions\` (legacy \`resumed\` or any named outcomes like \`approve\`, \`revise\`, \`replan\`, \`rework\`).
5. \`session_task\` — steers the owning Copilot session with rendered \`instructions\` (plus any per-run override and prior checkpoint note) and parks until the session calls \`loadmaster_complete_stage\` (or the operator completes it manually).
   - Fields: \`instructions\`, optional \`with\`, \`transitions\` (at least one non-failure/non-exhausted outcome such as \`completed\`).
6. \`agent_pool\` — spawns a parallel cross-model subagent review pool via \`ctx.parallel\` + \`ctx.agent\` (non-Anthropic models only; \`claude-*\` is rejected).
   - Fields: \`instructions\`, optional \`with\`, \`models\` (\`string[]\` or \`$bind\`), \`specialists\` (\`string[]\` or \`$bind\`), optional \`count\` (\`1..6\` or \`$bind\`), optional \`reasoningEffort\` (\`"low" | "medium" | "high"\`, default \`"medium"\`), optional \`remediateOn\` (\`"must-fix" | "should-fix"\`, default \`"must-fix"\`), optional \`timeoutSeconds\`, \`transitions\` (\`clean\`/\`needs_remediation\` or \`completed\`, plus optional \`exhausted\`/\`failure\`).
7. \`submachine\` — composes a reusable catalog state machine inline with isolated visit keys.
   - Fields: \`machine\` (import alias or \`name@version\`), \`with\`, \`transitions\`.
8. \`terminal\` — ends execution (\`status: succeeded | blocked | failed\`), optional \`summary\`, optional \`output\`.

## Bindings & Templates (Zero Eval)

## Executable Action Plugins

The \`loadmaster_guide\` result lists currently trusted \`executableActions\` with schemas,
outcomes and SHA-256 identities, plus \`pluginDiagnostics\`. Use only these registered names.
Third-party code has full local privileges; Loadmaster provides no sandbox.
YAML never contains inline executable code or plugin paths and cannot install, trust,
enable a directory or elevate permissions. Mere validation/catalog inspection never imports code.
The operator installs/approves plugins using the separate local \`action-admin.mjs\` CLI;
never offer approval as a workflow or agent stage. Reviewed/launched bundles pin exact
manifest, executable and local configuration content, including transitive submachine actions.
Missing, changed or revoked required artifacts stop launch/resume explicitly.
Author/install/update/revoke instructions and the versioned TypeScript contract ship in
\`action-api/\`; the optional Git example ships in \`action-examples/git-branch/\` and is never seeded or trusted automatically.

## Binding Rules

- Pointer binding: \`{ "$bind": "/inputs/prUrl" }\` or \`{ "$bind": "/states/poll_pr/output/headSha" }\` or \`{ "$bind": "/input/..." }\`
- Template binding (single-key object): \`{ "$template": "PR {{inputs.prUrl}} updated" }\`
- Safe \`{{placeholder}}\` interpolation in \`session.wake\` \`promptTemplate\` using \`templateValues\` (external string values are automatically fenced as untrusted data).

## Built-in v1 Actions

${renderBuiltinActionsSection()}

## Live Portfolio Management

For multi-PR \`pr-portfolio-watch\` runs, use \`loadmaster_portfolio\` (\`action: "inspect" | "add" | "remove" | "reassign" | "set_interval"\`) to inspect per-target cursors/schedules/errors or mutate membership and intervals in place without restarting the SDK run.

## Moderated Specialist Reviews (\`loadmaster_review_playbooks\`)

For owning-session moderated multi-specialist reviews (used by \`dev-feature-lifecycle\` v3.0.0), use \`loadmaster_review_playbooks\`:
- \`action: "list"\` — lists all 13 packaged specialist playbooks and mandatory core rosters (\`plan\`: 5 core; \`impl\` / \`pr_feedback\`: 6 core).
- \`action: "compose_panel"\` — validates add-ons (\`<= 10\` total panel cap), non-Anthropic model pool, explicit reasoning effort (\`medium\` default), and standard context tier.
- \`action: "get_playbook"\` — called on the owning host (where Loadmaster is installed); returns \`assembledBrief\`, a self-contained reviewer brief inlining the specialist playbook, perspective overlay, shared Toulmin evidence protocol, and Type-Driven Development guide (for \`type-safety\`) with zero local relative file dependencies. Send \`assembledBrief\` inline to every new or replacement reviewer (local or remote) along with pinned artifacts/snapshots and target-host repo coordinates. \`shared-protocol\` and \`type-driven-development\` are auto-inlined, not standalone specialist IDs. Keep individual per-specialist reports and debate notes in run/phase/pass-scoped internal working storage (never human-facing docs, gate summaries, external posts, or transcripts).
- \`action: "list_authoring"\` and \`action: "get_authoring_playbook"\` (\`guide: "scope-doc" | "impl-plan"\`) — distinct bundled coordinator authoring guides & annotated templates (never valid specialist IDs; \`impl-plan\` automatically inlines \`type-driven-development.md\`). Any \`session_task\` with \`authoringPlaybook: scope-doc | impl-plan\` automatically receives the complete untruncated guide in a trusted section outside \`<untrusted-data>\` (while keeping per-run instruction overrides and review output preferences, failing explicitly if missing, and requiring inline handoff if delegating authorship to a remote session).
Pair moderated review \`session_task\` stages with \`review.evaluate_verdict\` and \`lifecycle.pin_document\` to enforce local evidence references, engine-owned per-phase/per-batch pass ledgers, roster/model/add-on completeness, full 40-char base/head SHA and artifact version pinning, debate bounds, and 5-review / 4-remediation pass caps in code. Optional \`reviewOutputInstructions\` text guides presentation across stages. The session chooses unspecified details and verifies each local reference (which may identify a collection). Preferences never authorize publishing or bypass approvals. Every \`session_task\` automatically receives its bound \`with:\` values in an untrusted \`## Stage Context (Untrusted Data)\` block even when custom instructions are active.

## Recommended Authoring Flow

1. Call \`loadmaster_validate\` with \`{ yaml }\` to verify schema, action outcomes, bindings, and graph reachability.
2. Call \`loadmaster_propose\` with \`{ yaml, prefillInputs? }\` to stage the validated draft (with resolved transitive submachines) for visual human review.
3. Open the \`loadmaster\` canvas so the user can inspect the Capability & Contract Audit, React Flow graph, and semantic diff. Choose **Approve & Save** to save only, or **Approve & Start…** to review inputs and confirm with **Approve & Start**.
`;
