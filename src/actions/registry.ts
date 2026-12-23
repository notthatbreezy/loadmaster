import { renderMustacheTemplate } from "../definition/bindings.js";
import type { JsonObject, JsonSchemaObject, JsonValue } from "../definition/types.js";
import type { TraceStore, WakeReceipt } from "../storage/trace-store.js";
import {
  GhCliApiClient,
  parsePullRequestUrl,
  pollPullRequest,
  type GitHubApiClient,
} from "./github-pr.js";
import { executePortfolioPoll } from "./portfolio-watch.js";
import {
  ARTIFACT_SLOTS,
  evaluateModeratedReviewPass,
  validateArtifactPlacementRef,
  validateLifecycleIntake,
  type ArtifactSlot,
} from "../review/moderated-review.js";

export type WakeDeliveryMode = "immediate" | "enqueue";

export interface ActionExecutionContext {
  readonly runId: string;
  readonly sessionId?: string;
  readonly visitKey: string;
  readonly signal?: AbortSignal;
  readonly now?: () => number;
  readonly traceStore: TraceStore;
  readonly wakeOwningSession: (
    prompt: string,
    options?: { readonly deliveryMode?: WakeDeliveryMode },
  ) => Promise<{ messageId: string | null }>;
  readonly githubClient: GitHubApiClient;
}

export interface ActionResult {
  readonly outcome: string;
  readonly output: JsonValue;
  readonly wakeReceipt?: WakeReceipt;
}

export interface BuiltinActionDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: JsonSchemaObject;
  readonly outputSchema?: JsonSchemaObject;
  readonly outcomes: readonly string[];
  readonly identity?: import("../definition/types.js").PinnedActionIdentity;
  readonly assertIntegrity?: () => void;
  readonly execute: (input: JsonObject, ctx: ActionExecutionContext) => Promise<ActionResult>;
}

export function createBuiltinActionRegistry(): ReadonlyMap<string, BuiltinActionDefinition> {
  const actions: BuiltinActionDefinition[] = [
    {
      name: "github.pull_request.poll",
      description: "Read-only poll of a GitHub or GHE PR's head SHA and paginated discussion fingerprint via gh api.",
      inputSchema: {
        type: "object",
        required: ["prUrl", "cursorHeadSha", "cursorFingerprint"],
        properties: {
          prUrl: { type: "string", minLength: 1 },
          cursorHeadSha: { type: "string" },
          cursorFingerprint: { type: "string", minLength: 1 },
        },
      },
      outcomes: ["unchanged", "updated", "closed", "failure"],
      execute: async (input, ctx) => {
        const res = await pollPullRequest(
          {
            prUrl: String(input.prUrl),
            cursorHeadSha: String(input.cursorHeadSha),
            cursorFingerprint: String(input.cursorFingerprint),
          },
          ctx.githubClient,
          ctx.signal,
          ctx.now ? { now: ctx.now } : undefined,
        );
        return { outcome: res.outcome, output: res.output };
      },
    },
    {
      name: "github.pull_request.portfolio_poll",
      description:
        "Bounded read-only poll of a mutable multi-PR portfolio with per-target schedules/cursors, per-PR error isolation, optional deduplicated CI/conflict/readiness transitions, and trusted coordinator routing wake payloads.",
      inputSchema: {
        type: "object",
        required: ["targets"],
        properties: {
          portfolioName: { type: "string" },
          targets: { type: "array" },
          defaultPollMinutes: { type: "number", minimum: 0.25, maximum: 1440 },
          maxConcurrentPolls: { type: "integer", minimum: 1, maximum: 5 },
          stopWhenEmpty: { type: "boolean" },
          signals: {
            type: "object",
            properties: {
              ci: { type: "boolean" },
              conflicts: { type: "boolean" },
              readiness: { type: "boolean" },
            },
          },
        },
      },
      outcomes: ["unchanged", "events", "all_retired", "failure"],
      execute: async (input, ctx) => {
        const res = await executePortfolioPoll(input, ctx);
        return { outcome: res.outcome, output: res.output };
      },
    },
    {
      name: "session.wake",
      description: "Render a safe templated prompt from upstream outputs and wake the owning Copilot session via session.send with durable outbox deduplication.",
      inputSchema: {
        type: "object",
        required: ["promptTemplate"],
        properties: {
          promptTemplate: { type: "string", minLength: 1 },
          templateValues: { type: "object" },
          cursor: { type: "object" },
          deliveryMode: { type: "string", enum: ["immediate", "enqueue"] },
        },
      },
      outcomes: ["woken", "failure"],
      execute: async (input, ctx) => {
        const template = String(input.promptTemplate);
        const deliveryMode: WakeDeliveryMode =
          input.deliveryMode === "enqueue" ? "enqueue" : "immediate";
        const rawTemplateValues =
          input.templateValues && typeof input.templateValues === "object" && !Array.isArray(input.templateValues)
            ? (input.templateValues as JsonObject)
            : {};
        const fencedValues = fenceUntrustedTemplateValues(rawTemplateValues);
        const basePrompt = renderMustacheTemplate(template, fencedValues).trim();
        const eventId = `wake:${ctx.runId}:${ctx.visitKey}`;
        const existing = ctx.traceStore.findOutbox(ctx.runId, eventId);

        if (existing && existing.status === "admitted") {
          const receipt: WakeReceipt = {
            eventId: existing.eventId,
            messageId: existing.messageId,
            sentAt: existing.sentAt,
            promptPreview: existing.promptPreview,
            deduplicated: true,
          };
          return {
            outcome: "woken",
            output: {
              eventId: receipt.eventId,
              messageId: receipt.messageId,
              sentAt: receipt.sentAt,
              promptPreview: receipt.promptPreview,
              deduplicated: true,
              cursor: input.cursor ?? null,
            },
            wakeReceipt: receipt,
          };
        }

        const isInterruptedRetry = existing?.status === "pending";
        const renderedPrompt = isInterruptedRetry
          ? `[Loadmaster Wake Event: ${eventId} — retry after interrupted delivery; ignore if already handled]\n${basePrompt}`
          : `[Loadmaster Wake Event: ${eventId}]\n${basePrompt}`;
        const promptPreview = renderedPrompt.slice(0, 240);
        const startedAt = new Date().toISOString();

        // Persist pending intent before invoking session.send so a crash mid-send is detectable on replay.
        ctx.traceStore.upsertOutbox(ctx.runId, {
          eventId,
          visitKey: ctx.visitKey,
          status: "pending",
          prompt: renderedPrompt,
          promptPreview,
          messageId: null,
          sentAt: startedAt,
        });

        const sent = await ctx.wakeOwningSession(renderedPrompt, { deliveryMode });
        const sentAt = new Date().toISOString();
        ctx.traceStore.upsertOutbox(ctx.runId, {
          eventId,
          visitKey: ctx.visitKey,
          status: "admitted",
          prompt: renderedPrompt,
          promptPreview,
          messageId: sent.messageId,
          sentAt,
        });

        const receipt: WakeReceipt = {
          eventId,
          messageId: sent.messageId,
          sentAt,
          promptPreview,
          deduplicated: false,
        };

        return {
          outcome: "woken",
          output: {
            eventId: receipt.eventId,
            messageId: receipt.messageId,
            sentAt: receipt.sentAt,
            promptPreview: receipt.promptPreview,
            deduplicated: false,
            cursor: input.cursor ?? null,
          },
          wakeReceipt: receipt,
        };
      },
    },
    {
      name: "schedule.stop",
      description: "Persistently disarm recurrence for the current workflow instance.",
      inputSchema: {
        type: "object",
        properties: {
          reason: { type: "string" },
        },
      },
      outcomes: ["stopped"],
      execute: async (input, ctx) => {
        const reason =
          typeof input.reason === "string" && input.reason.trim().length > 0
            ? input.reason.trim()
            : "Disarmed by workflow schedule.stop action.";
        ctx.traceStore.markScheduleStopped(ctx.runId, reason);
        return {
          outcome: "stopped",
          output: {
            stopped: true,
            reason,
            stoppedAt: new Date().toISOString(),
            ...(input.error !== undefined ? { priorError: input.error, error: input.error } : {}),
          },
        };
      },
    },
    {
      name: "data.pass",
      description: "Pure deterministic data projection / pass-through action.",
      inputSchema: {
        type: "object",
      },
      outcomes: ["ok"],
      execute: async (input) => {
        return {
          outcome: "ok",
          output: input,
        };
      },
    },
    {
      name: "lifecycle.prepare_intake",
      description:
        "Validates dev-feature-lifecycle entryMode, internal-only skipGates (scope/plan), anti-spec-anchoring provenance, non-Anthropic model pool, and monitoring mode.",
      inputSchema: {
        type: "object",
      },
      outcomes: ["issue", "rough_idea", "existing_impl", "existing_pr", "failure"],
      execute: async (input) => {
        const res = validateLifecycleIntake(input);
        return {
          outcome: res.outcome,
          output: res.output,
        };
      },
    },
    {
      name: "lifecycle.verify_portfolio_event",
      description:
        "Verifies an incoming portfolio PR event matches the active canonical PR URL, confirmed ownerSessionId, and has not already been handled (eventId deduplication).",
      inputSchema: {
        type: "object",
        required: [
          "prUrl",
          "expectedPrUrl",
          "ownerSessionId",
          "expectedOwnerSessionId",
          "eventId",
        ],
      },
      outcomes: ["accepted", "ignore"],
      execute: async (input): Promise<ActionResult> => {
        const rawPrUrl = typeof input.prUrl === "string" ? input.prUrl.trim() : "";
        const rawExpectedPrUrl =
          typeof input.expectedPrUrl === "string" ? input.expectedPrUrl.trim() : "";
        const ownerSessionId =
          typeof input.ownerSessionId === "string" ? input.ownerSessionId.trim() : "";
        const expectedOwnerSessionId =
          typeof input.expectedOwnerSessionId === "string"
            ? input.expectedOwnerSessionId.trim()
            : "";
        const eventId = typeof input.eventId === "string" ? input.eventId.trim() : "";
        const lastHandledEventId =
          typeof input.lastHandledEventId === "string" ? input.lastHandledEventId.trim() : "";

        const normPr = parsePullRequestUrl(rawPrUrl);
        const normExpected = parsePullRequestUrl(rawExpectedPrUrl);
        const prMatches =
          normPr.ok && normExpected.ok
            ? normPr.target.canonicalUrl === normExpected.target.canonicalUrl
            : rawPrUrl.length > 0 && rawPrUrl === rawExpectedPrUrl;
        const ownerMatches =
          ownerSessionId.length > 0 &&
          expectedOwnerSessionId.length > 0 &&
          ownerSessionId === expectedOwnerSessionId;
        const isFresh = eventId.length > 0 && eventId !== lastHandledEventId;

        if (!prMatches || !ownerMatches || !isFresh) {
          const reason = !prMatches
            ? `PR URL mismatch ("${rawPrUrl}" !== "${rawExpectedPrUrl}")`
            : !ownerMatches
              ? `ownerSessionId mismatch ("${ownerSessionId}" !== "${expectedOwnerSessionId}")`
              : `duplicate eventId "${eventId}"`;
          return {
            outcome: "ignore",
            output: { ignored: true, reason, eventId },
          };
        }
        return {
          outcome: "accepted",
          output: {
            accepted: true,
            prUrl: normPr.ok ? normPr.target.canonicalUrl : rawPrUrl,
            ownerSessionId,
            eventId,
          },
        };
      },
    },
    {
      name: "lifecycle.pin_document",
      description:
        "Validates an artifact reference against the resolved artifactPlacement plan (explicit Marginal vs Markdown, no external URLs, shared evolving document identity across stages) and returns pinned document/section metadata alongside passthrough fields.",
      inputSchema: {
        type: "object",
        required: ["slot", "artifactRef"],
      },
      outcomes: ["ok", "failure"],
      execute: async (input): Promise<ActionResult> => {
        const rawSlot = typeof input.slot === "string" ? input.slot : "";
        if (!(ARTIFACT_SLOTS as readonly string[]).includes(rawSlot)) {
          return {
            outcome: "failure",
            output: {
              error: `Invalid artifact slot "${rawSlot}". Expected one of: ${ARTIFACT_SLOTS.join(", ")}.`,
            },
          };
        }
        const artifactRef = typeof input.artifactRef === "string" ? input.artifactRef : "";
        const checked = validateArtifactPlacementRef({
          slot: rawSlot as ArtifactSlot,
          artifactRef,
          placementPlan: input.artifactPlacement,
          pinnedSharedDocRef: input.pinnedSharedDocRef,
        });
        if (!checked.ok) {
          return {
            outcome: "failure",
            output: { error: checked.error },
          };
        }
        return {
          outcome: "ok",
          output: {
            ...input,
            artifactRef: checked.artifactRef,
            documentRef: checked.documentRef,
            artifactSection: checked.section,
            ...(rawSlot === "scope" ? { scopeArtifactSection: checked.section } : {}),
            ...(rawSlot === "plan" ? { planArtifactSection: checked.section } : {}),
            destinationKind: checked.destinationKind,
            pinnedSharedDocRef: checked.pinnedSharedDocRef,
          },
        };
      },
    },
    {
      name: "review.evaluate_verdict",
      description:
        "Code-enforced verdict evaluator for owning-session moderated reviews (core roster, required add-ons, configured non-Anthropic pool, debate bounds, full SHA / version pinning, incomplete-panel never-clean, engine-owned 5-review / 4-remediation caps).",
      inputSchema: {
        type: "object",
        required: [
          "phase",
          "assignedSpecialists",
          "completedSpecialists",
          "modelsUsed",
          "findingsReportRef",
          "reviewerRoster",
        ],
      },
      outcomes: ["clean", "remediate", "stale_revision", "incomplete", "exhausted", "failure"],
      execute: async (input, ctx) => {
        const phase = typeof input.phase === "string" ? input.phase : "";
        const batchId = typeof input.batchId === "string" ? input.batchId.trim() : "";
        if (phase === "pr_feedback" && !batchId) {
          return {
            outcome: "failure",
            output: {
              error: 'phase "pr_feedback" requires a non-empty batchId (eventId) for isolated pass tracking.',
            },
          };
        }
        const ledgerKey = phase === "pr_feedback" ? `pr_feedback:${batchId}` : `${phase}:root`;
        const resetEpoch = input.resetEpoch === true;
        const engineCounts = ctx.traceStore.resolveReviewPassCounts(
          ctx.runId,
          ledgerKey,
          ctx.visitKey,
          resetEpoch,
        );
        const res = evaluateModeratedReviewPass(input, engineCounts);
        if (res.outcome !== "failure") {
          ctx.traceStore.recordReviewPassOutcome(ctx.runId, ledgerKey, {
            epoch: engineCounts.epoch,
            resetEpoch,
            visitKey: ctx.visitKey,
            reviewPass: engineCounts.reviewPass,
            remediationPass: engineCounts.remediationPass,
            outcome: res.outcome,
          });
        }
        return {
          outcome: res.outcome,
          output: res.output,
        };
      },
    },
  ];

  return new Map(actions.map((a) => [a.name, a]));
}

const SAFE_IDENTIFIER_RE = /^(?:https:\/\/[a-z0-9.-]+\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/pull\/\d+|[0-9a-f]{7,64}|[a-z0-9_-]{1,32})$/i;
const MAX_FENCED_STRING_LEN = 4000;

export function fenceUntrustedTemplateValues(values: JsonObject): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [key, val] of Object.entries(values)) {
    out[key] = fenceJsonValue(val, false);
  }
  return out;
}

/**
 * Unconditionally fence every non-empty string value (without exempting short
 * identifier strings) for stage instructions and checkpoint handoff notes.
 */
export function fenceAllTemplateValues(values: JsonObject): JsonObject {
  const out: Record<string, JsonValue> = {};
  for (const [key, val] of Object.entries(values)) {
    out[key] = fenceJsonValue(val, true);
  }
  return out;
}

export function fenceUntrustedStringUnconditional(raw: string): string {
  const trimmed = raw.slice(0, MAX_FENCED_STRING_LEN);
  if (trimmed.length === 0) return "";
  const sanitized = trimmed
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/<\s*\/?\s*untrusted-data\b[^>]*>/gi, "[redacted-tag]")
    .replace(/untrusted-data/gi, "[redacted-tag]");
  return `<untrusted-data>${sanitized}</untrusted-data>`;
}

function fenceJsonValue(val: JsonValue, unconditional: boolean): JsonValue {
  if (typeof val === "string") {
    const trimmed = val.slice(0, MAX_FENCED_STRING_LEN);
    if (trimmed.length === 0 || (!unconditional && SAFE_IDENTIFIER_RE.test(trimmed))) {
      return trimmed;
    }
    const sanitized = trimmed
      .replace(/[\u200B-\u200D\uFEFF]/g, "")
      .replace(/<\s*\/?\s*untrusted-data\b[^>]*>/gi, "[redacted-tag]")
      .replace(/untrusted-data/gi, "[redacted-tag]");
    return `<untrusted-data>${sanitized}</untrusted-data>`;
  }
  if (Array.isArray(val)) {
    return val.map((item) => fenceJsonValue(item, unconditional));
  }
  if (val && typeof val === "object") {
    const obj: Record<string, JsonValue> = {};
    for (const [k, v] of Object.entries(val)) {
      obj[k] = fenceJsonValue(v, unconditional);
    }
    return obj;
  }
  return val;
}

export function getKnownBuiltinActionNames(): ReadonlySet<string> {
  return new Set(createBuiltinActionRegistry().keys());
}

export function getKnownBuiltinActionOutcomes(): ReadonlyMap<string, ReadonlySet<string>> {
  const map = new Map<string, ReadonlySet<string>>();
  for (const [name, def] of createBuiltinActionRegistry()) {
    map.set(name, new Set(def.outcomes));
  }
  return map;
}

export function createDefaultGitHubClient(): GitHubApiClient {
  return new GhCliApiClient();
}
