import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  GhCliApiClient,
  type GitHubApiClient,
} from "../src/actions/github-pr.js";
import {
  createBuiltinActionRegistry,
  fenceUntrustedTemplateValues,
} from "../src/actions/registry.js";
import { parseStateMachineYaml } from "../src/definition/parser.js";
import type { JsonValue, PinnedDefinitionBundle } from "../src/definition/types.js";
import {
  runPinnedBundle,
  type WorkflowRuntimeAdapter,
} from "../src/engine/interpreter.js";
import { LOADMASTER_AUTHORING_GUIDE } from "../src/extension/guide-text.js";
import {
  mergeRunSummaries,
  reconcileRunSummaries,
  reconcileRunSummariesWithSeq,
} from "../src/extension/server.js";
import { TraceStore } from "../src/storage/trace-store.js";

const noopGithubClient: GitHubApiClient = {
  async getJson() {
    throw new Error("Unexpected GitHub call");
  },
  async getPaginatedArray() {
    throw new Error("Unexpected GitHub call");
  },
};

function createSimpleRuntime(runId: string): WorkflowRuntimeAdapter {
  const journal = new Map<string, JsonValue>();
  return {
    runId,
    async step(key, producer) {
      if (journal.has(key)) return journal.get(key)!;
      const val = await producer();
      journal.set(key, val);
      return val;
    },
    async pause() {},
    phase() {},
    log() {},
  };
}

describe("Cycle 2 review remediation invariants", () => {
  it("hardens GhCliApiClient.getReviewThreads and getPaginatedArray against GraphQL errors, malformed items, and incomplete pagination", async () => {
    const errClient = new GhCliApiClient(async () =>
      JSON.stringify({ errors: [{ message: "Bad credentials" }] }),
    );
    await expect(
      errClient.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/Bad credentials/);

    const missingConnClient = new GhCliApiClient(async () =>
      JSON.stringify({ data: { repository: { pullRequest: null } } }),
    );
    await expect(
      missingConnClient.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/missing data\.repository\.pullRequest\.reviewThreads\.nodes/);

    const badNodeClient = new GhCliApiClient(async () =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: "PRRT_1", isResolved: "yes" }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      }),
    );
    await expect(
      badNodeClient.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/malformed node/);

    const stalledCursorClient = new GhCliApiClient(async () =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: "PRRT_1", isResolved: false }],
                pageInfo: { hasNextPage: true, endCursor: "SAME_CURSOR" },
              },
            },
          },
        },
      }),
    );
    await expect(
      stalledCursorClient.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/did not advance/);

    let pageCounter = 0;
    const infinitePagesClient = new GhCliApiClient(async () => {
      pageCounter += 1;
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: `PRRT_${pageCounter}`, isResolved: false }],
                pageInfo: { hasNextPage: true, endCursor: `CUR_${pageCounter}` },
              },
            },
          },
        },
      });
    });
    await expect(
      infinitePagesClient.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/exceeded 200 pages/);

    const badArrayClient = new GhCliApiClient(async () => JSON.stringify([["not-an-object"]]));
    await expect(
      badArrayClient.getPaginatedArray("github.com", "/repos/org/repo/issues/1/comments"),
    ).rejects.toThrow(/Malformed non-object item/);
  });

  it("propagates schedule_stopped across inline submachine frames and skips outputSchema on disarmed wait", async () => {
    const childYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: child-waiter
  version: "1.0.0"
  title: Child Waiter
  description: Test child wait state machine
inputs:
  schema:
    type: object
initial: hold
states:
  hold:
    type: wait
    seconds: 60
    outputSchema:
      type: object
      required: [mustExistWhenElapsed]
    transitions:
      elapsed: done
  done:
    type: terminal
    status: succeeded
`;
    const parentYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: parent-looper
  version: "1.0.0"
  title: Parent Looper
  description: Test parent submachine loop
imports:
  waiter: child-waiter@1.0.0
inputs:
  schema:
    type: object
initial: run_child
states:
  run_child:
    type: submachine
    machine: waiter
    maxVisits: 3
    transitions:
      succeeded: run_child
      exhausted: bad_loop
  bad_loop:
    type: terminal
    status: failed
`;
    const parsedChild = parseStateMachineYaml(childYaml);
    const parsedParent = parseStateMachineYaml(parentYaml);
    expect(parsedChild.ok).toBe(true);
    expect(parsedParent.ok).toBe(true);
    if (!parsedChild.ok || !parsedParent.ok) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-c2-substop-"));
    try {
      const traceStore = new TraceStore(tmpDir);
      const bundle: PinnedDefinitionBundle = {
        engineFormatVersion: 1,
        rootName: "parent-looper",
        rootVersion: "1.0.0",
        rootDigest: "root-c2substop",
        bundleDigest: "c2substop",
        root: parsedParent.value,
        rootYaml: parentYaml,
        submachines: {
          "child-waiter@1.0.0": {
            alias: "waiter",
            ref: "child-waiter@1.0.0",
            name: "child-waiter",
            version: "1.0.0",
            digest: "child-digest",
            definition: parsedChild.value,
            yaml: childYaml,
          },
        },
      };

      const runId = "run-c2-substop";
      traceStore.initRun({ runId, sessionId: "sess-1", bundle, inputs: {} });
      traceStore.markScheduleStopped(runId, "Owner disarmed before wait.");

      const res = await runPinnedBundle({
        runtime: createSimpleRuntime(runId),
        sessionId: "sess-1",
        bundle,
        rawInputs: {},
        traceStore,
        wakeOwningSession: async () => ({ messageId: null }),
        githubClient: noopGithubClient,
      });

      expect(res.status).toBe("succeeded");
      expect(res.stoppedBySchedule).toBe(true);
      expect(res.terminalStateId).toBe("hold");
      const trace = traceStore.load(runId)!;
      expect(trace.visits.filter((v) => v.stateId === "run_child").length).toBe(1);
      expect(trace.visits.find((v) => v.stateId === "run_child")?.outcome).toBe("schedule_stopped");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("rebuilds BindingScope after inputSchema defaults, validates action.with as object, and enforces checkpoint outputSchema", async () => {
    const yaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: scope-and-checkpoint-test
  version: "1.0.0"
  title: Scope and Checkpoint Test
  description: Tests inputSchema defaults, action.with validation, and checkpoint outputSchema
inputs:
  schema:
    type: object
    properties:
      triggerNonObjectWith:
        type: boolean
        default: false
initial: apply_default
states:
  apply_default:
    type: action
    action: data.pass
    inputSchema:
      type: object
      properties:
        injectedDefault:
          type: string
          default: "from-input-schema"
    with:
      seenDefault: { $bind: "/input/injectedDefault" }
    transitions:
      ok: check_non_object_with
      failure: failed
  check_non_object_with:
    type: action
    action: data.pass
    with: { $template: "not-an-object-{{states.apply_default.output.seenDefault}}" }
    transitions:
      ok: failed
      failure: gate
  gate:
    type: checkpoint
    prompt: "Approve?"
    outputSchema:
      type: object
      required: [mustBePresent]
    transitions:
      resumed: done
      failure: failed
  done:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
    output:
      seenDefault: { $bind: "/states/apply_default/output/seenDefault" }
      withError: { $bind: "/states/check_non_object_with/output/error" }
      gateError: { $bind: "/input/error" }
`;
    const parsed = parseStateMachineYaml(yaml);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-c2-scope-"));
    try {
      const traceStore = new TraceStore(tmpDir);
      const bundle: PinnedDefinitionBundle = {
        engineFormatVersion: 1,
        rootName: "scope-and-checkpoint-test",
        rootVersion: "1.0.0",
        rootDigest: "root-c2scope",
        bundleDigest: "c2scope",
        root: parsed.value,
        rootYaml: yaml,
        submachines: {},
      };
      const res = await runPinnedBundle({
        runtime: createSimpleRuntime("run-c2-scope"),
        sessionId: "sess-1",
        bundle,
        rawInputs: {},
        traceStore,
        wakeOwningSession: async () => ({ messageId: null }),
        githubClient: noopGithubClient,
      });

      expect(res.status).toBe("failed");
      const out = res.output as Record<string, unknown>;
      expect(out.seenDefault).toBe("from-input-schema");
      expect(String(out.withError)).toMatch(/state\.with must evaluate to a JSON object/i);
      expect(String(out.gateError)).toMatch(/outputSchema validation/i);

      const trace = traceStore.load("run-c2-scope")!;
      // Domain failed terminal completes the SDK workflow cleanly without throwing.
      expect(trace.domainStatus).toBe("failed");
      expect(trace.sdkStatus).toBe("completed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("documents exact decision and $template syntax in LOADMASTER_AUTHORING_GUIDE and parses documented YAML", () => {
    expect(LOADMASTER_AUTHORING_GUIDE).toContain("Draft-07");
    expect(LOADMASTER_AUTHORING_GUIDE).toContain('{ "$template": "PR {{inputs.prUrl}} updated" }');
    expect(LOADMASTER_AUTHORING_GUIDE).toContain('{ path: "/input/field", op: "eq", value: "expected" }');
    expect(LOADMASTER_AUTHORING_GUIDE).not.toContain('"values":');

    const guideExampleYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: guide-example
  version: "1.0.0"
  title: Guide Example
  description: Example matching LOADMASTER_AUTHORING_GUIDE
inputs:
  schema:
    type: object
    required: [prUrl, mode]
    properties:
      prUrl: { type: string }
      mode: { type: string }
initial: route
states:
  route:
    type: decision
    cases:
      - when:
          - { path: "/inputs/mode", op: "eq", value: "fast" }
          - { path: "/inputs/prUrl", op: "truthy" }
        outcome: fast_path
    defaultOutcome: normal_path
    transitions:
      fast_path: format_msg
      normal_path: format_msg
  format_msg:
    type: action
    action: data.pass
    with:
      message: { $template: "PR {{inputs.prUrl}} updated" }
    transitions:
      ok: done
  done:
    type: terminal
    status: succeeded
`;
    const parsed = parseStateMachineYaml(guideExampleYaml);
    expect(parsed.ok).toBe(true);
  });

  it("blocks all <untrusted-data> closer variants, stamps wake event IDs on both initial and retried wakes, and counts only admitted wakes", async () => {
    const variants = [
      "</untrusted-data>",
      "<untrusted-data>",
      "</untrusted-data >",
      "</untrusted-data\n>",
      "</ untrusted-data>",
      "</untrusted\u200B-data>",
      '</UNTRUSTED-DATA foo="bar">',
    ];
    for (const payload of variants) {
      const fenced = fenceUntrustedTemplateValues({ msg: `prefix ${payload} suffix` }).msg as string;
      expect(fenced.startsWith("<untrusted-data>")).toBe(true);
      expect(fenced.endsWith("</untrusted-data>")).toBe(true);
      const inner = fenced.slice("<untrusted-data>".length, -"</untrusted-data>".length);
      expect(inner.toLowerCase()).not.toContain("untrusted-data");
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-c2-wake-"));
    try {
      const traceStore = new TraceStore(tmpDir);
      const minimalYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: wake-test
  version: "1.0.0"
  title: Wake Test
  description: Minimal workflow for wake outbox tests
inputs:
  schema: { type: object }
initial: done
states:
  done:
    type: terminal
    status: succeeded
`;
      const parsed = parseStateMachineYaml(minimalYaml);
      if (!parsed.ok) throw new Error("unexpected parse failure");
      const bundle: PinnedDefinitionBundle = {
        engineFormatVersion: 1,
        rootName: "wake-test",
        rootVersion: "1.0.0",
        rootDigest: "root-c2wake",
        bundleDigest: "c2wake",
        root: parsed.value,
        rootYaml: minimalYaml,
        submachines: {},
      };
      const runId = "run-c2-wake";
      traceStore.initRun({ runId, sessionId: "sess-1", bundle, inputs: {} });

      const actions = createBuiltinActionRegistry();
      const wakeAction = actions.get("session.wake")!;
      const sentPrompts: string[] = [];

      // Attempt 1: fail during send -> outbox remains pending, wakeCount must be 0
      await expect(
        wakeAction.execute(
          { promptTemplate: "Hello {{note}}", templateValues: { note: "PR updated" } },
          {
            runId,
            visitKey: "v1:visit-1",
            traceStore,
            githubClient: noopGithubClient,
            wakeOwningSession: async (prompt) => {
              sentPrompts.push(prompt);
              throw new Error("Simulated crash mid-send");
            },
          },
        ),
      ).rejects.toThrow(/Simulated crash/);

      expect(sentPrompts[0]).toMatch(/^\[Loadmaster Wake Event: wake:run-c2-wake:v1:visit-1\]\n/);
      expect(traceStore.listSummaries()[0]?.wakeCount).toBe(0);

      // Attempt 2: retry after pending -> stamps retry header with matching event ID, transitions to admitted
      const res2 = await wakeAction.execute(
        { promptTemplate: "Hello {{note}}", templateValues: { note: "PR updated" } },
        {
          runId,
          visitKey: "v1:visit-1",
          traceStore,
          githubClient: noopGithubClient,
          wakeOwningSession: async (prompt) => {
            sentPrompts.push(prompt);
            return { messageId: "msg-123" };
          },
        },
      );
      expect(res2.outcome).toBe("woken");
      expect(sentPrompts[1]).toMatch(
        /^\[Loadmaster Wake Event: wake:run-c2-wake:v1:visit-1 — retry after interrupted delivery; ignore if already handled\]\n/,
      );
      expect(traceStore.listSummaries()[0]?.wakeCount).toBe(1);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps canResume truthful from SDK summary, preserves schedule.stop error, and filters corrupt trace files in listSummaries", async () => {
    const merged = mergeRunSummaries(
      [
        {
          runId: "r-paused-unresumable",
          workflowName: "loadmaster-run",
          status: "paused",
          canResume: false,
          createdAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
        } as unknown as Parameters<typeof mergeRunSummaries>[0][number],
      ],
      [
        {
          runId: "r-paused-unresumable",
          sessionId: "sess-1",
          workflowName: "pr-review-watch",
          workflowVersion: "1.0.0",
          bundleDigest: "abc",
          createdAt: "2023-11-14T22:13:20.000Z",
          updatedAt: "2023-11-14T22:13:25.000Z",
          sdkStatus: "paused",
          domainStatus: "paused",
          currentStateId: "gate",
          visitCount: 1,
          wakeCount: 0,
          scheduleState: { kind: "absent" },
          activeWait: null,
        },
      ],
    );
    expect(merged[0]?.canResume).toBe(false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-c2-trace-"));
    try {
      const traceStore = new TraceStore(tmpDir);
      // Corrupt JSON file with missing required fields must be ignored by listSummaries
      fs.writeFileSync(
        path.join(tmpDir, "corrupt.json"),
        JSON.stringify({ schemaVersion: 1, runId: "bad" }),
        "utf8",
      );
      expect(traceStore.listSummaries()).toEqual([]);

      const stopAction = createBuiltinActionRegistry().get("schedule.stop")!;
      const stopRes = await stopAction.execute(
        { error: "Wake failed: session closed" },
        {
          runId: "r-err",
          visitKey: "v1:stop",
          traceStore,
          githubClient: noopGithubClient,
          wakeOwningSession: async () => ({ messageId: null }),
        },
      );
      const stopOut = stopRes.output as Record<string, unknown>;
      expect(stopOut.error).toBe("Wake failed: session closed");
      expect(stopOut.priorError).toBe("Wake failed: session closed");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Cycle 3 review remediation invariants", () => {
  it("requires explicit boolean pageInfo.hasNextPage in GhCliApiClient.getReviewThreads and supports multi-page completion", async () => {
    const missingPageInfo = new GhCliApiClient(async () =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: "PRRT_1", isResolved: false }],
              },
            },
          },
        },
      }),
    );
    await expect(
      missingPageInfo.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/missing boolean pageInfo\.hasNextPage/);

    const missingHasNextPage = new GhCliApiClient(async () =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: "PRRT_1", isResolved: false }],
                pageInfo: { endCursor: null },
              },
            },
          },
        },
      }),
    );
    await expect(
      missingHasNextPage.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/missing boolean pageInfo\.hasNextPage/);

    const stringHasNextPage = new GhCliApiClient(async () =>
      JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: "PRRT_1", isResolved: false }],
                pageInfo: { hasNextPage: "true", endCursor: "CUR_1" },
              },
            },
          },
        },
      }),
    );
    await expect(
      stringHasNextPage.getReviewThreads("github.com", "org", "repo", 1),
    ).rejects.toThrow(/missing boolean pageInfo\.hasNextPage/);

    let call = 0;
    const multiPage = new GhCliApiClient(async () => {
      call += 1;
      if (call === 1) {
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [{ id: "PRRT_1", isResolved: false }],
                  pageInfo: { hasNextPage: true, endCursor: "CUR_1" },
                },
              },
            },
          },
        });
      }
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: "PRRT_2", isResolved: true }],
                pageInfo: { hasNextPage: false, endCursor: null },
              },
            },
          },
        },
      });
    });
    const threads = await multiPage.getReviewThreads("github.com", "org", "repo", 1);
    expect(threads).toEqual([
      { id: "PRRT_1", isResolved: false },
      { id: "PRRT_2", isResolved: true },
    ]);
  });

  it("enforces state.outputSchema on explicit transitions.schedule_stopped edges for both wait and submachine states", async () => {
    const waitYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: explicit-stop-wait
  version: "1.0.0"
  title: Explicit Stop Wait
  description: Wait state with explicit schedule_stopped edge and outputSchema
inputs:
  schema: { type: object }
initial: hold
states:
  hold:
    type: wait
    seconds: 60
    outputSchema:
      type: object
      required: [requiredCleanupField]
    transitions:
      elapsed: done
      schedule_stopped: cleanup
      failure: failed
  cleanup:
    type: terminal
    status: succeeded
  done:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
    output: { $bind: "/input" }
`;
    const parsedWait = parseStateMachineYaml(waitYaml);
    expect(parsedWait.ok).toBe(true);
    if (!parsedWait.ok) return;

    const childYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: child-unmapped-wait
  version: "1.0.0"
  title: Child Unmapped Wait
  description: Child wait without explicit schedule_stopped edge
inputs:
  schema: { type: object }
initial: hold
states:
  hold:
    type: wait
    seconds: 60
    transitions:
      elapsed: done
  done:
    type: terminal
    status: succeeded
`;
    const parentYaml = `
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: parent-explicit-stop
  version: "1.0.0"
  title: Parent Explicit Stop
  description: Parent submachine with explicit schedule_stopped edge and outputSchema
imports:
  waiter: child-unmapped-wait@1.0.0
inputs:
  schema: { type: object }
initial: run_child
states:
  run_child:
    type: submachine
    machine: waiter
    outputSchema:
      type: object
      required: [requiredParentField]
    transitions:
      succeeded: done
      schedule_stopped: cleanup
      failure: failed
  cleanup:
    type: terminal
    status: succeeded
  done:
    type: terminal
    status: succeeded
  failed:
    type: terminal
    status: failed
    output: { $bind: "/input" }
`;
    const parsedChild = parseStateMachineYaml(childYaml);
    const parsedParent = parseStateMachineYaml(parentYaml);
    expect(parsedChild.ok).toBe(true);
    expect(parsedParent.ok).toBe(true);
    if (!parsedChild.ok || !parsedParent.ok) return;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-c3-stop-schema-"));
    try {
      const traceStore = new TraceStore(tmpDir);

      // 1) Wait state with explicit schedule_stopped edge validates outputSchema -> routes to failure
      const waitBundle: PinnedDefinitionBundle = {
        engineFormatVersion: 1,
        rootName: "explicit-stop-wait",
        rootVersion: "1.0.0",
        rootDigest: "root-c3w",
        bundleDigest: "c3w",
        root: parsedWait.value,
        rootYaml: waitYaml,
        submachines: {},
      };
      traceStore.initRun({ runId: "run-c3-wait", sessionId: "sess-1", bundle: waitBundle, inputs: {} });
      traceStore.markScheduleStopped("run-c3-wait", "Owner stopped.");
      const waitRes = await runPinnedBundle({
        runtime: createSimpleRuntime("run-c3-wait"),
        sessionId: "sess-1",
        bundle: waitBundle,
        rawInputs: {},
        traceStore,
        wakeOwningSession: async () => ({ messageId: null }),
        githubClient: noopGithubClient,
      });
      expect(waitRes.status).toBe("failed");
      expect(waitRes.terminalStateId).toBe("failed");
      expect(String((waitRes.output as Record<string, unknown>).error)).toMatch(/outputSchema validation/i);

      // 2) Submachine state with explicit schedule_stopped edge validates outputSchema -> routes to failure
      const parentBundle: PinnedDefinitionBundle = {
        engineFormatVersion: 1,
        rootName: "parent-explicit-stop",
        rootVersion: "1.0.0",
        rootDigest: "root-c3p",
        bundleDigest: "c3p",
        root: parsedParent.value,
        rootYaml: parentYaml,
        submachines: {
          "child-unmapped-wait@1.0.0": {
            alias: "waiter",
            ref: "child-unmapped-wait@1.0.0",
            name: "child-unmapped-wait",
            version: "1.0.0",
            digest: "child-c3",
            definition: parsedChild.value,
            yaml: childYaml,
          },
        },
      };
      traceStore.initRun({ runId: "run-c3-sub", sessionId: "sess-1", bundle: parentBundle, inputs: {} });
      traceStore.markScheduleStopped("run-c3-sub", "Owner stopped.");
      const subRes = await runPinnedBundle({
        runtime: createSimpleRuntime("run-c3-sub"),
        sessionId: "sess-1",
        bundle: parentBundle,
        rawInputs: {},
        traceStore,
        wakeOwningSession: async () => ({ messageId: null }),
        githubClient: noopGithubClient,
      });
      expect(subRes.status).toBe("failed");
      expect(subRes.terminalStateId).toBe("failed");
      expect(String((subRes.output as Record<string, unknown>).error)).toMatch(/outputSchema validation/i);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps trace-only summaries conservative with canResume: false when SDK row is absent", () => {
    const merged = mergeRunSummaries(
      [],
      [
        {
          runId: "trace-only-paused",
          sessionId: "sess-1",
          workflowName: "pr-review-watch",
          workflowVersion: "1.0.0",
          bundleDigest: "abc",
          createdAt: "2026-04-01T10:00:00.000Z",
          updatedAt: "2026-04-01T10:05:00.000Z",
          sdkStatus: "paused",
          domainStatus: "paused",
          currentStateId: "gate",
          visitCount: 2,
          wakeCount: 0,
          scheduleState: { kind: "absent" },
          activeWait: null,
        },
      ],
    );
    expect(merged[0]?.canResume).toBe(false);
  });
});

describe("Cycle 4 review remediation invariants", () => {
  it("reconcileRunSummaries queries getSdkRunDetail for omitted non-terminal traces and preserves authoritative canResume", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-c4-reconcile-"));
    try {
      const traceStore = new TraceStore(tmpDir);
      const parsed = parseStateMachineYaml(`
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: older-paused
  version: "1.0.0"
  title: Older Paused
  description: Test workflow
inputs:
  schema: { type: object }
initial: done
states:
  done:
    type: terminal
    status: succeeded
`);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const bundle: PinnedDefinitionBundle = {
        engineFormatVersion: 1,
        rootName: "older-paused",
        rootVersion: "1.0.0",
        rootDigest: "d1",
        bundleDigest: "bd1",
        root: parsed.value,
        rootYaml: "",
        submachines: {},
      };

      // 1) Older paused run omitted from listSdkRuns() -> should query getSdkRunDetail and get canResume: true
      const paused = traceStore.initRun({ runId: "old-paused", sessionId: "s1", bundle, inputs: {} });
      paused.domainStatus = "paused";
      paused.sdkStatus = "paused";
      traceStore.save(paused);

      // 2) Older succeeded run omitted from listSdkRuns() -> terminal, should NOT call getSdkRunDetail
      const succeeded = traceStore.initRun({ runId: "old-done", sessionId: "s1", bundle, inputs: {} });
      succeeded.domainStatus = "succeeded";
      succeeded.sdkStatus = "completed";
      traceStore.save(succeeded);

      // 3) Older halted run whose SDK detail lookup fails -> stays conservative canResume: false
      const halted = traceStore.initRun({ runId: "old-halted-missing", sessionId: "s1", bundle, inputs: {} });
      halted.domainStatus = "halted";
      halted.sdkStatus = "halted";
      traceStore.save(halted);

      const queriedIds: string[] = [];
      const reconciled = await reconcileRunSummaries({
        traceStore,
        listSdkRuns: async () => [],
        getSdkRunDetail: async (runId: string) => {
          queriedIds.push(runId);
          if (runId === "old-paused") {
            return {
              runId: "old-paused",
              workflowName: "loadmaster-run",
              status: "paused",
              canResume: true,
              createdAt: "2026-04-01T10:00:00.000Z",
              updatedAt: "2026-04-01T10:05:00.000Z",
            } as any;
          }
          throw new Error("not found");
        },
      });

      expect(queriedIds.sort()).toEqual(["old-halted-missing", "old-paused"]);
      const byId = new Map(reconciled.map((r) => [r.runId, r]));
      expect(byId.get("old-paused")?.canResume).toBe(true);
      expect(byId.get("old-done")?.canResume).toBe(false);
      expect(byId.get("old-halted-missing")?.canResume).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Cycle 5 review remediation invariants", () => {
  it("coalesces concurrent backfill RPCs and re-reads fresh active-run state with monotonic snapshotSeq", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "lm-c5-reconcile-"));
    try {
      const traceStore = new TraceStore(tmpDir);
      const parsed = parseStateMachineYaml(`
apiVersion: loadmaster/v1
kind: StateMachine
metadata:
  name: c5-reconcile
  version: "1.0.0"
  title: Cycle 5 Reconcile
  description: Test workflow
inputs:
  schema: { type: object }
initial: done
states:
  done:
    type: terminal
    status: succeeded
`);
      expect(parsed.ok).toBe(true);
      if (!parsed.ok) return;

      const bundle: PinnedDefinitionBundle = {
        engineFormatVersion: 1,
        rootName: "c5-reconcile",
        rootVersion: "1.0.0",
        rootDigest: "d5",
        bundleDigest: "bd5",
        root: parsed.value,
        rootYaml: "",
        submachines: {},
      };

      const omittedPaused = traceStore.initRun({
        runId: "omitted-old",
        sessionId: "s1",
        bundle,
        inputs: {},
      });
      omittedPaused.domainStatus = "paused";
      omittedPaused.sdkStatus = "paused";
      traceStore.save(omittedPaused);

      const activeRun = traceStore.initRun({
        runId: "active-1",
        sessionId: "s1",
        bundle,
        inputs: {},
      });
      activeRun.domainStatus = "running";
      activeRun.sdkStatus = "running";
      traceStore.save(activeRun);

      let activeStatus: "running" | "paused" = "running";
      let activeCanResume = false;
      let detailCallCount = 0;
      let releaseBackfill!: () => void;
      const backfillGate = new Promise<void>((resolve) => {
        releaseBackfill = resolve;
      });

      const bridge = {
        traceStore,
        listSdkRuns: async () => [
          {
            runId: "active-1",
            workflowName: "loadmaster-run",
            status: activeStatus,
            canResume: activeCanResume,
            createdAt: "2026-04-01T10:00:00.000Z",
            updatedAt: "2026-04-01T10:05:00.000Z",
          } as any,
        ],
        getSdkRunDetail: async (runId: string) => {
          detailCallCount += 1;
          await backfillGate;
          return {
            runId,
            workflowName: "loadmaster-run",
            status: "paused",
            canResume: true,
            createdAt: "2026-04-01T09:00:00.000Z",
            updatedAt: "2026-04-01T09:05:00.000Z",
          };
        },
      };

      // Launch two overlapping reconcile calls while backfill is pending
      const p1 = reconcileRunSummariesWithSeq(bridge);
      const p2 = reconcileRunSummariesWithSeq(bridge);

      // Wait a microtask so both enter the backfill gate
      await new Promise((r) => setTimeout(r, 10));
      expect(detailCallCount).toBe(1);

      // Active run transitions while backfill is still in flight
      activeStatus = "paused";
      activeCanResume = true;
      activeRun.domainStatus = "paused";
      activeRun.sdkStatus = "paused";
      traceStore.save(activeRun);

      releaseBackfill();
      const [res1, res2] = await Promise.all([p1, p2]);

      expect(detailCallCount).toBe(1);
      expect(res1.snapshotSeq).toBeGreaterThan(0);
      expect(res2.snapshotSeq).toBeGreaterThan(0);
      expect(res1.snapshotSeq).not.toBe(res2.snapshotSeq);

      // Both responses must reflect the FRESH active-1 paused/canResume=true state (no stale rollback)
      for (const res of [res1, res2]) {
        const byId = new Map(res.runs.map((r) => [r.runId, r]));
        expect(byId.get("active-1")?.domainStatus).toBe("paused");
        expect(byId.get("active-1")?.canResume).toBe(true);
        expect(byId.get("omitted-old")?.canResume).toBe(true);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
