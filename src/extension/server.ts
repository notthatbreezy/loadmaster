import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { URL } from "node:url";
import type { PullRequestHeadInfo } from "../actions/github-pr.js";
import { buildCapabilityAudit } from "../definition/parser.js";
import { hasForbiddenProtoKey, isPlainObject } from "../definition/schema.js";
import type { JsonObject } from "../definition/types.js";
import type { CatalogLoadedDefinition, ProposedDraft, WorkflowCatalog } from "../storage/catalog.js";
import type { ActiveWaitInfo, PendingGateInfo, RunTraceProjection, TraceStore } from "../storage/trace-store.js";
import type { ScheduleState } from "../scheduling/schedule.js";
import type { WorkflowRunSummary } from "@microsoft/copilot-sdk/extension";

export type CanvasTab = "run" | "review" | "history";

export interface MergedRunSummary {
  readonly runId: string;
  readonly displayLabel: string;
  readonly targetKey: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  readonly bundleDigest: string;
  readonly domainStatus: string;
  readonly sdkStatus: string;
  readonly currentStateId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt: string | null;
  readonly visitCount: number;
  readonly wakeCount: number;
  readonly canResume: boolean;
  readonly hasTrace: boolean;
  readonly superseded?: boolean;
  readonly scheduleState?: ScheduleState;
  readonly activeWait?: ActiveWaitInfo | null;
  readonly pendingGate?: PendingGateInfo | null;
}

export interface LoadmasterHostBridge {
  readonly sessionId: string;
  readonly workspacePath?: string;
  readonly catalog: WorkflowCatalog;
  readonly traceStore: TraceStore;
  getUiState(): {
    activeTab: CanvasTab;
    selectedRunId: string | null;
    selectedWorkflowName: string | null;
    activeDraft: ProposedDraft | null;
  };
  setUiState(patch: Partial<{
    activeTab: CanvasTab;
    selectedRunId: string | null;
    selectedWorkflowName: string | null;
    activeDraft: ProposedDraft | null;
  }>): void;
  startWorkflowRun(params: {
    workflowName: string;
    inputs: JsonObject;
    expectedDigest?: string;
    replaceRunId?: string;
    stageInstructionOverrides?: Record<string, string>;
  }): Promise<{ runId: string; status: string; bundleDigest: string }>;
  resumeWorkflowRun(runId: string): Promise<{ runId: string; status: string }>;
  resolveRunGate?(params: {
    runId: string;
    visitKey?: string;
    stageToken?: string;
    stateId?: string;
    outcome?: string;
    note?: string;
    output?: JsonObject;
    metadata?: JsonObject;
    completedBy?: "agent" | "user";
  }): Promise<{ runId: string; visitKey: string; outcome: string; status: string }>;
  updateStageInstructions?(params: {
    runId: string;
    stateId: string;
    instructions: string | null;
  }): { runId: string; stateId: string; stageInstructionOverrides: Record<string, string> };
  pauseWorkflowRun?(runId: string): Promise<{ runId: string; paused: boolean }>;
  cancelWorkflowRun(runId: string): Promise<{ runId: string; cancelled: boolean }>;
  stopRunSchedule(runId: string, reason: string): { runId: string; stopped: boolean };
  getPullRequestHead?(prUrl: string): Promise<PullRequestHeadInfo>;
  listSdkRuns(): Promise<readonly WorkflowRunSummary[]>;
  getSdkRunDetail(runId: string): Promise<unknown>;
  proposeDraft(params: {
    yamlText: string;
    prefillInputs?: JsonObject;
  }): ProposedDraft;
  approveDraft(params: {
    draftId: string;
    expectedDigest?: string;
    launch?: boolean;
    inputs?: JsonObject;
    stageInstructionOverrides?: Record<string, string>;
  }): Promise<{
    saved: { name: string; version: string; digest: string };
    launched?: { runId: string; status: string; bundleDigest: string };
  }>;
  updateCatalogMetadata?(params: {
    name: string;
    title?: string | null;
    description?: string;
  }): CatalogLoadedDefinition;
  updateDraftMetadata?(params: {
    draftId: string;
    title?: string | null;
    description?: string;
    version?: string;
  }): ProposedDraft;
  discardDraft?(draftId: string): { draftId: string; discarded: boolean };
}

export interface LoadmasterHttpServer {
  readonly url: string;
  readonly authUrl: string;
  readonly authToken: string;
  readonly port: number;
  broadcast(event: string, payload: unknown): void;
  close(): Promise<void>;
}

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly extra?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
  }
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
  ".woff2": "font/woff2",
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(payload);
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new HttpError(413, `Request body exceeds ${MAX_JSON_BODY_BYTES} byte limit.`);
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Malformed JSON request body.");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new HttpError(400, "Request body must be a JSON object.");
  }
  return parsed as Record<string, unknown>;
}

export function toIsoTimestamp(value: string | number | undefined): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  return new Date().toISOString();
}

export function mergeRunSummaries(
  sdkRuns: readonly WorkflowRunSummary[],
  traceSummaries: ReturnType<TraceStore["listSummaries"]>,
): MergedRunSummary[] {
  const byRunId = new Map<string, MergedRunSummary>();

  for (const t of traceSummaries) {
    byRunId.set(t.runId, {
      runId: t.runId,
      displayLabel: t.displayLabel ?? t.runId.slice(0, 8),
      targetKey: t.targetKey ?? `${t.workflowName}::run::${t.runId}`,
      workflowName: t.workflowName,
      workflowVersion: t.workflowVersion,
      bundleDigest: t.bundleDigest,
      domainStatus: t.domainStatus,
      sdkStatus: t.sdkStatus,
      currentStateId: t.currentStateId,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      completedAt: t.completedAt ?? null,
      visitCount: t.visitCount,
      wakeCount: t.wakeCount,
      canResume: false,
      hasTrace: true,
      ...(t.superseded ? { superseded: true } : {}),
      scheduleState: t.scheduleState,
      activeWait: t.activeWait,
      pendingGate: t.pendingGate ?? null,
    });
  }

  for (const s of sdkRuns) {
    if (s.workflowName !== "loadmaster-run") continue;
    const existing = byRunId.get(s.runId);
    const sdkCreatedIso = toIsoTimestamp(s.createdAt);
    const sdkUpdatedIso = toIsoTimestamp(s.updatedAt);

    if (existing) {
      // A Loadmaster-superseded or cancelled trace must never be overridden back to
      // "halted" / canResume=true by a lagging or stale SDK run summary.
      if (existing.superseded === true || existing.domainStatus === "cancelled") {
        byRunId.set(s.runId, {
          ...existing,
          sdkStatus: s.status,
          domainStatus: "cancelled",
          updatedAt: existing.updatedAt >= sdkUpdatedIso ? existing.updatedAt : sdkUpdatedIso,
          canResume: false,
        });
        continue;
      }

      let reconciledStatus = existing.domainStatus;
      if (s.status === "paused") {
        reconciledStatus = "paused";
      } else if (s.status === "running") {
        reconciledStatus = "running";
      } else if (s.status === "cancelled") {
        reconciledStatus = "cancelled";
      } else if (s.status === "error") {
        reconciledStatus = existing.domainStatus === "running" ? "failed" : existing.domainStatus;
      } else if (s.status === "halted") {
        reconciledStatus = "halted";
      } else if (s.status === "completed") {
        reconciledStatus = existing.domainStatus === "running" ? "succeeded" : existing.domainStatus;
      }

      byRunId.set(s.runId, {
        ...existing,
        sdkStatus: s.status,
        domainStatus: reconciledStatus,
        updatedAt: existing.updatedAt >= sdkUpdatedIso ? existing.updatedAt : sdkUpdatedIso,
        canResume: Boolean(s.canResume),
      });
    } else {
      byRunId.set(s.runId, {
        runId: s.runId,
        displayLabel: s.runId.slice(0, 8),
        targetKey: `loadmaster-run::run::${s.runId}`,
        workflowName: "loadmaster-run",
        workflowVersion: "0",
        bundleDigest: "",
        domainStatus:
          s.status === "error"
            ? "failed"
            : s.status === "completed"
              ? "succeeded"
              : s.status,
        sdkStatus: s.status,
        currentStateId: null,
        createdAt: sdkCreatedIso,
        updatedAt: sdkUpdatedIso,
        completedAt:
          s.status === "completed" || s.status === "error" || s.status === "cancelled"
            ? sdkUpdatedIso
            : null,
        visitCount: 0,
        wakeCount: 0,
        canResume: Boolean(s.canResume),
        hasTrace: false,
      });
    }
  }

  return Array.from(byRunId.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

let nextSnapshotSeq = 0;
const inFlightBackfillsByStore = new WeakMap<object, Map<string, Promise<unknown>>>();

function allocateSnapshotSeq(): number {
  nextSnapshotSeq += 1;
  return nextSnapshotSeq;
}

function getBackfillMap(storeKey: object): Map<string, Promise<unknown>> {
  let map = inFlightBackfillsByStore.get(storeKey);
  if (!map) {
    map = new Map<string, Promise<unknown>>();
    inFlightBackfillsByStore.set(storeKey, map);
  }
  return map;
}

function toSdkSummaryFromDetail(detail: unknown): WorkflowRunSummary | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const d = detail as Record<string, unknown>;
  if (typeof d.runId !== "string" || typeof d.status !== "string") return null;
  return {
    runId: d.runId,
    workflowName:
      typeof d.workflowName === "string" && d.workflowName.length > 0
        ? d.workflowName
        : "loadmaster-run",
    status: d.status as WorkflowRunSummary["status"],
    canResume: Boolean(d.canResume),
    createdAt:
      typeof d.createdAt === "number" || typeof d.createdAt === "string"
        ? d.createdAt
        : 0,
    updatedAt:
      typeof d.updatedAt === "number" || typeof d.updatedAt === "string"
        ? d.updatedAt
        : 0,
  } as WorkflowRunSummary;
}

export async function reconcileRunSummariesWithSeq(
  bridge: Pick<LoadmasterHostBridge, "listSdkRuns" | "getSdkRunDetail" | "traceStore">,
): Promise<{ runs: MergedRunSummary[]; snapshotSeq: number }> {
  const initialSeq = allocateSnapshotSeq();
  const initialSdkRuns = await bridge.listSdkRuns().catch(() => [] as WorkflowRunSummary[]);
  const initialTraces = bridge.traceStore.listSummaries();
  const seenRunIds = new Set(initialSdkRuns.map((s) => s.runId));

  const missingNonTerminal = initialTraces.filter(
    (t) =>
      !seenRunIds.has(t.runId) &&
      (t.domainStatus === "paused" || t.domainStatus === "halted" || t.domainStatus === "running"),
  );

  if (missingNonTerminal.length === 0) {
    return {
      runs: mergeRunSummaries(initialSdkRuns, initialTraces),
      snapshotSeq: initialSeq,
    };
  }

  const backfillMap = getBackfillMap(bridge.traceStore);
  const details = await Promise.all(
    missingNonTerminal.map((t) => {
      const existing = backfillMap.get(t.runId);
      if (existing) return existing;
      const promise = bridge
        .getSdkRunDetail(t.runId)
        .catch(() => null)
        .finally(() => {
          if (backfillMap.get(t.runId) === promise) {
            backfillMap.delete(t.runId);
          }
        });
      backfillMap.set(t.runId, promise);
      return promise;
    }),
  );

  // Re-read fresh SDK runs and traces after awaiting slow historical backfills so an earlier
  // request delayed by backfill never rolls back fresher active-run state.
  // If the second listSdkRuns fails transiently, fall back to initialSdkRuns rather than [].
  const freshSeq = allocateSnapshotSeq();
  const freshSdkRuns = await bridge.listSdkRuns().catch(() => initialSdkRuns);
  const freshTraces = bridge.traceStore.listSummaries();
  const freshSeenIds = new Set(freshSdkRuns.map((s) => s.runId));

  const extraSdkRuns: WorkflowRunSummary[] = [];
  for (const detail of details) {
    const parsed = toSdkSummaryFromDetail(detail);
    if (parsed && !freshSeenIds.has(parsed.runId)) {
      extraSdkRuns.push(parsed);
    }
  }

  return {
    runs: mergeRunSummaries([...freshSdkRuns, ...extraSdkRuns], freshTraces),
    snapshotSeq: freshSeq,
  };
}

export async function reconcileRunSummaries(
  bridge: Pick<LoadmasterHostBridge, "listSdkRuns" | "getSdkRunDetail" | "traceStore">,
): Promise<MergedRunSummary[]> {
  const { runs } = await reconcileRunSummariesWithSeq(bridge);
  return runs;
}

export const MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS = 32_768;
export const MAX_GATE_NOTE_CHARS = 16_384;
export const MAX_GATE_OUTPUT_BYTES = 131_072;
export const MAX_GATE_METADATA_BYTES = 32_768;

function parseStageInstructionOverrides(raw: unknown): Record<string, string> | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw) || hasForbiddenProtoKey(raw)) {
    throw new HttpError(400, "stageInstructionOverrides must be a plain object mapping stateId to string.");
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v !== "string") {
      throw new HttpError(400, `stageInstructionOverrides["${k}"] must be a string.`);
    }
    if (v.length > MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS) {
      throw new HttpError(
        400,
        `stageInstructionOverrides["${k}"] exceeds maximum length of ${MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS} characters.`,
      );
    }
    if (v.trim().length > 0) {
      out[k] = v;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function startLoadmasterServer(
  bridge: LoadmasterHostBridge,
  canvasDistDir: string,
): Promise<LoadmasterHttpServer> {
  const authToken = crypto.randomBytes(24).toString("base64url");
  const resolvedCanvasRoot = path.resolve(canvasDistDir);
  const sseClients = new Set<http.ServerResponse>();
  let listeningPort = 0;

  const broadcast = (event: string, payload: unknown): void => {
    const line = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(line);
      } catch {
        sseClients.delete(res);
      }
    }
  };

  const validateApiRequest = (req: http.IncomingMessage, reqUrl: URL): void => {
    const allowedHosts = new Set([`127.0.0.1:${listeningPort}`, `localhost:${listeningPort}`]);
    const hostHeader = req.headers.host;
    if (!hostHeader || !allowedHosts.has(hostHeader)) {
      throw new HttpError(403, "Forbidden Host header.");
    }
    const originHeader = req.headers.origin;
    if (originHeader !== undefined) {
      const allowedOrigins = new Set([
        `http://127.0.0.1:${listeningPort}`,
        `http://localhost:${listeningPort}`,
      ]);
      if (!allowedOrigins.has(originHeader)) {
        throw new HttpError(403, "Forbidden Origin header.");
      }
    }
    const headerToken =
      typeof req.headers["x-loadmaster-token"] === "string"
        ? req.headers["x-loadmaster-token"]
        : "";
    const queryToken = reqUrl.searchParams.get("token") ?? "";
    const provided = headerToken || queryToken;
    if (!provided || !constantTimeTokenMatch(provided, authToken)) {
      throw new HttpError(403, "Missing or invalid Loadmaster auth token.");
    }
  };

  const server = http.createServer(async (req, res) => {
    try {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = reqUrl.pathname;
      const method = req.method ?? "GET";

      if (pathname.startsWith("/api/")) {
        validateApiRequest(req, reqUrl);
      }

      if (pathname === "/api/events" && method === "GET") {
        res.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ sessionId: bridge.sessionId })}\n\n`);
        sseClients.add(res);
        req.on("close", () => {
          sseClients.delete(res);
        });
        return;
      }

      if (pathname === "/api/state" && method === "GET") {
        const catalogList = bridge.catalog.list();
        const { runs, snapshotSeq } = await reconcileRunSummariesWithSeq(bridge);
        sendJson(res, 200, {
          sessionId: bridge.sessionId,
          workspacePath: bridge.workspacePath ?? null,
          ui: bridge.getUiState(),
          catalog: catalogList.entries,
          runs,
          snapshotSeq,
        });
        return;
      }

      if (pathname === "/api/catalog" && method === "GET") {
        sendJson(res, 200, { workflows: bridge.catalog.list().entries });
        return;
      }

      const catalogMatch = /^\/api\/catalog\/([^/]+)$/.exec(pathname);
      if (catalogMatch && method === "GET") {
        const name = decodeURIComponent(catalogMatch[1] ?? "");
        const loaded = bridge.catalog.get(name);
        if (!loaded) {
          sendJson(res, 404, { error: `Workflow "${name}" not found.` });
          return;
        }
        const resolvedBundle = bridge.catalog.resolveBundleFromLoaded(loaded);
        sendJson(res, 200, {
          name: loaded.name,
          version: loaded.version,
          digest: loaded.digest,
          bundleDigest: resolvedBundle.ok ? resolvedBundle.bundle.bundleDigest : null,
          bundleError: resolvedBundle.ok ? null : resolvedBundle.error,
          updatedAt: loaded.updatedAt,
          rawYaml: loaded.yaml,
          definition: loaded.definition,
          audit: resolvedBundle.ok
            ? buildCapabilityAudit(loaded.definition, resolvedBundle.bundle.submachines, resolvedBundle.bundle.actionIdentities)
            : loaded.audit,
        });
        return;
      }

      const catalogMetadataMatch = /^\/api\/catalog\/([^/]+)\/metadata$/.exec(pathname);
      if (catalogMetadataMatch && method === "PATCH") {
        const name = decodeURIComponent(catalogMetadataMatch[1] ?? "");
        const body = await readJsonBody(req);
        if (
          body.title !== undefined &&
          body.title !== null &&
          typeof body.title !== "string"
        ) {
          throw new HttpError(400, "title must be a string or null when provided.");
        }
        if (body.description !== undefined && typeof body.description !== "string") {
          throw new HttpError(400, "description must be a string when provided.");
        }
        const title = body.title;
        const description = body.description;
        if (title === undefined && description === undefined) {
          throw new HttpError(400, "Provide title and/or description to update.");
        }
        let saved: CatalogLoadedDefinition;
        if (bridge.updateCatalogMetadata) {
          saved = bridge.updateCatalogMetadata({ name, title, description });
        } else {
          const res = bridge.catalog.updateMetadata(name, { title, description });
          if (!res.ok) {
            throw new HttpError(res.code === "not_found" ? 404 : 400, res.message);
          }
          saved = res.saved;
        }
        const resolvedBundle = bridge.catalog.resolveBundleFromLoaded(saved);
        sendJson(res, 200, {
          name: saved.name,
          version: saved.version,
          digest: saved.digest,
          bundleDigest: resolvedBundle.ok ? resolvedBundle.bundle.bundleDigest : null,
          bundleError: resolvedBundle.ok ? null : resolvedBundle.error,
          updatedAt: saved.updatedAt,
          rawYaml: saved.yaml,
          definition: saved.definition,
          audit: resolvedBundle.ok
            ? buildCapabilityAudit(saved.definition, resolvedBundle.bundle.submachines, resolvedBundle.bundle.actionIdentities)
            : saved.audit,
        });
        return;
      }

      const draftMetadataMatch = /^\/api\/drafts\/([^/]+)\/metadata$/.exec(pathname);
      if (draftMetadataMatch && method === "PATCH") {
        const draftId = decodeURIComponent(draftMetadataMatch[1] ?? "");
        const body = await readJsonBody(req);
        if (
          body.title !== undefined &&
          body.title !== null &&
          typeof body.title !== "string"
        ) {
          throw new HttpError(400, "title must be a string or null when provided.");
        }
        if (body.description !== undefined && typeof body.description !== "string") {
          throw new HttpError(400, "description must be a string when provided.");
        }
        if (body.version !== undefined && typeof body.version !== "string") {
          throw new HttpError(400, "version must be a string when provided.");
        }
        const title = body.title;
        const description = body.description;
        const version = body.version;
        if (title === undefined && description === undefined && version === undefined) {
          throw new HttpError(400, "Provide title, description, and/or version to update.");
        }
        if (!bridge.updateDraftMetadata) {
          throw new HttpError(400, "Draft metadata editing is unavailable.");
        }
        const draft = bridge.updateDraftMetadata({ draftId, title, description, version });
        sendJson(res, 200, { draft });
        return;
      }

      const draftDiscardMatch = /^\/api\/drafts\/([^/]+)\/discard$/.exec(pathname);
      if (draftDiscardMatch && method === "POST") {
        const draftId = decodeURIComponent(draftDiscardMatch[1] ?? "");
        if (!bridge.discardDraft) {
          throw new HttpError(400, "Draft discard is unavailable.");
        }
        const result = bridge.discardDraft(draftId);
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/drafts/propose" && method === "POST") {
        const body = await readJsonBody(req);
        const yamlText = typeof body.yamlText === "string" ? body.yamlText : "";
        const draft = bridge.proposeDraft({
          yamlText,
          prefillInputs:
            body.prefillInputs && typeof body.prefillInputs === "object" && !Array.isArray(body.prefillInputs)
              ? (body.prefillInputs as JsonObject)
              : undefined,
        });
        sendJson(res, 200, { draft });
        return;
      }

      if (pathname === "/api/drafts/approve" && method === "POST") {
        const body = await readJsonBody(req);
        const draftId = typeof body.draftId === "string" ? body.draftId : "";
        const expectedDigest =
          typeof body.expectedDigest === "string" ? body.expectedDigest.trim() : "";
        if (!expectedDigest) {
          throw new HttpError(
            400,
            "expectedDigest is required and must be a non-empty bundle digest.",
          );
        }
        const stageInstructionOverrides = parseStageInstructionOverrides(
          body.stageInstructionOverrides,
        );
        const result = await bridge.approveDraft({
          draftId,
          expectedDigest,
          launch: Boolean(body.launch),
          inputs:
            body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
              ? (body.inputs as JsonObject)
              : undefined,
          stageInstructionOverrides,
        });
        sendJson(res, 200, result);
        return;
      }

      if (pathname === "/api/runs/start" && method === "POST") {
        const body = await readJsonBody(req);
        const workflowName = typeof body.workflowName === "string" ? body.workflowName : "";
        const expectedDigest =
          typeof body.expectedDigest === "string" ? body.expectedDigest.trim() : "";
        if (!expectedDigest) {
          throw new HttpError(
            400,
            "expectedDigest is required and must be a non-empty bundle digest.",
          );
        }
        if (
          body.replaceRunId !== undefined &&
          (typeof body.replaceRunId !== "string" || body.replaceRunId.trim().length === 0)
        ) {
          throw new HttpError(400, "replaceRunId must be a non-empty string when provided.");
        }
        const replaceRunId =
          typeof body.replaceRunId === "string" ? body.replaceRunId.trim() : undefined;
        const inputs =
          body.inputs && typeof body.inputs === "object" && !Array.isArray(body.inputs)
            ? (body.inputs as JsonObject)
            : {};
        const stageInstructionOverrides = parseStageInstructionOverrides(
          body.stageInstructionOverrides,
        );
        const started = await bridge.startWorkflowRun({
          workflowName,
          inputs,
          expectedDigest,
          replaceRunId,
          stageInstructionOverrides,
        });
        sendJson(res, 200, started);
        return;
      }

      if (pathname === "/api/runs" && method === "GET") {
        const { runs, snapshotSeq } = await reconcileRunSummariesWithSeq(bridge);
        sendJson(res, 200, { runs, snapshotSeq });
        return;
      }

      const runDetailMatch = /^\/api\/runs\/([^/]+)$/.exec(pathname);
      if (runDetailMatch && method === "GET") {
        const runId = decodeURIComponent(runDetailMatch[1] ?? "");
        const snapshotSeq = allocateSnapshotSeq();
        const sdkDetail = await bridge.getSdkRunDetail(runId).catch(() => null);
        const trace: RunTraceProjection | null = bridge.traceStore.load(runId);
        if (!trace && !sdkDetail) {
          sendJson(res, 404, { error: `Run "${runId}" not found.` });
          return;
        }
        sendJson(res, 200, { trace, sdkDetail, snapshotSeq });
        return;
      }

      if (pathname === "/api/github/pr-head" && method === "GET") {
        const prUrl = reqUrl.searchParams.get("prUrl") ?? "";
        if (!prUrl.trim()) {
          throw new HttpError(400, "Missing prUrl query parameter.");
        }
        if (!bridge.getPullRequestHead) {
          throw new HttpError(501, "Pull request lookup is unavailable.");
        }
        try {
          const info = await bridge.getPullRequestHead(prUrl);
          sendJson(res, 200, { ok: true, ...info });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status = message.startsWith("Invalid") || message.includes("not in allowed") || message.startsWith("Expected") || message.startsWith("PR URL") ? 400 : 502;
          sendJson(res, status, { ok: false, error: message });
        }
        return;
      }

      const resolveGateMatch = /^\/api\/runs\/([^/]+)\/resolve-gate$/.exec(pathname);
      if (resolveGateMatch && method === "POST") {
        const runId = decodeURIComponent(resolveGateMatch[1] ?? "");
        if (!bridge.resolveRunGate) {
          throw new HttpError(501, "Gate resolution is not supported by this host.");
        }
        const body = await readJsonBody(req);
        if (body.visitKey !== undefined && typeof body.visitKey !== "string") {
          throw new HttpError(400, "visitKey must be a string when provided.");
        }
        if (body.stageToken !== undefined && typeof body.stageToken !== "string") {
          throw new HttpError(400, "stageToken must be a string when provided.");
        }
        const visitKey = typeof body.visitKey === "string" ? body.visitKey.trim() : "";
        const stageToken = typeof body.stageToken === "string" ? body.stageToken.trim() : "";
        if (!visitKey && !stageToken) {
          throw new HttpError(400, "resolve-gate requires a non-empty visitKey or stageToken.");
        }
        if (body.stateId !== undefined && typeof body.stateId !== "string") {
          throw new HttpError(400, "stateId must be a string when provided.");
        }
        if (body.outcome !== undefined && typeof body.outcome !== "string") {
          throw new HttpError(400, "outcome must be a string when provided.");
        }
        if (body.note !== undefined && typeof body.note !== "string") {
          throw new HttpError(400, "note must be a string when provided.");
        }
        if (typeof body.note === "string" && body.note.length > MAX_GATE_NOTE_CHARS) {
          throw new HttpError(400, `note exceeds maximum length of ${MAX_GATE_NOTE_CHARS} characters.`);
        }
        if (body.output !== undefined) {
          if (!isPlainObject(body.output) || hasForbiddenProtoKey(body.output)) {
            throw new HttpError(400, "output must be a plain JSON object when provided.");
          }
          if (Buffer.byteLength(JSON.stringify(body.output), "utf8") > MAX_GATE_OUTPUT_BYTES) {
            throw new HttpError(400, `output exceeds maximum serialized size of ${MAX_GATE_OUTPUT_BYTES} bytes.`);
          }
        }
        if (body.metadata !== undefined) {
          if (!isPlainObject(body.metadata) || hasForbiddenProtoKey(body.metadata)) {
            throw new HttpError(400, "metadata must be a plain JSON object when provided.");
          }
          if (Buffer.byteLength(JSON.stringify(body.metadata), "utf8") > MAX_GATE_METADATA_BYTES) {
            throw new HttpError(400, `metadata exceeds maximum serialized size of ${MAX_GATE_METADATA_BYTES} bytes.`);
          }
        }
        const result = await bridge.resolveRunGate({
          runId,
          visitKey: visitKey || undefined,
          stageToken: stageToken || undefined,
          stateId: body.stateId,
          outcome: body.outcome,
          note: body.note,
          output: body.output as JsonObject | undefined,
          metadata: body.metadata as JsonObject | undefined,
          completedBy: "user",
        });
        sendJson(res, 200, result);
        return;
      }

      const stageInstructionsMatch = /^\/api\/runs\/([^/]+)\/stage-instructions$/.exec(pathname);
      if (stageInstructionsMatch && method === "PATCH") {
        const runId = decodeURIComponent(stageInstructionsMatch[1] ?? "");
        if (!bridge.updateStageInstructions) {
          throw new HttpError(501, "Stage instruction updates are not supported by this host.");
        }
        const body = await readJsonBody(req);
        if (typeof body.stateId !== "string" || body.stateId.trim().length === 0) {
          throw new HttpError(400, "stateId must be a non-empty string.");
        }
        if (body.instructions !== null && typeof body.instructions !== "string") {
          throw new HttpError(400, "instructions must be a string or null.");
        }
        if (
          typeof body.instructions === "string" &&
          body.instructions.length > MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS
        ) {
          throw new HttpError(
            400,
            `instructions exceeds maximum length of ${MAX_STAGE_INSTRUCTION_OVERRIDE_CHARS} characters.`,
          );
        }
        const result = bridge.updateStageInstructions({
          runId,
          stateId: body.stateId.trim(),
          instructions: body.instructions,
        });
        sendJson(res, 200, result);
        return;
      }

      const runActionMatch = /^\/api\/runs\/([^/]+)\/(resume|pause|cancel|stop-schedule)$/.exec(pathname);
      if (runActionMatch && method === "POST") {
        const runId = decodeURIComponent(runActionMatch[1] ?? "");
        const action = runActionMatch[2];
        if (action === "resume") {
          const result = await bridge.resumeWorkflowRun(runId);
          sendJson(res, 200, result);
          return;
        }
        if (action === "pause") {
          if (!bridge.pauseWorkflowRun) {
            throw new HttpError(501, "Pause is not supported by this host.");
          }
          const result = await bridge.pauseWorkflowRun(runId);
          sendJson(res, 200, result);
          return;
        }
        if (action === "cancel") {
          const result = await bridge.cancelWorkflowRun(runId);
          sendJson(res, 200, result);
          return;
        }
        if (action === "stop-schedule") {
          const body = await readJsonBody(req);
          const reason =
            typeof body.reason === "string" && body.reason.trim()
              ? body.reason.trim()
              : "Stopped by operator from Loadmaster canvas.";
          const result = bridge.stopRunSchedule(runId, reason);
          sendJson(res, 200, result);
          return;
        }
      }

      // Static file serving for bundled Vite React Flow UI with strict root containment
      const rawPathPart = (req.url ?? "/").split("?")[0] ?? "/";
      let decodedRawPath: string;
      try {
        decodedRawPath = decodeURIComponent(rawPathPart);
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Malformed path.");
        return;
      }
      if (/(^|[\\/])\.\.([\\/]|$)/.test(decodedRawPath) || decodedRawPath.includes("\0")) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden path.");
        return;
      }
      const requested = pathname === "/" ? "/index.html" : pathname;
      let decodedPathname: string;
      try {
        decodedPathname = decodeURIComponent(requested);
      } catch {
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Malformed path.");
        return;
      }
      const resolved = path.resolve(resolvedCanvasRoot, "." + decodedPathname);
      if (
        resolved !== resolvedCanvasRoot &&
        !resolved.startsWith(resolvedCanvasRoot + path.sep)
      ) {
        res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Forbidden path.");
        return;
      }

      let filePath = resolved;
      if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        filePath = path.join(resolvedCanvasRoot, "index.html");
      }

      if (!fs.existsSync(filePath)) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Loadmaster canvas UI bundle not found. Run `npm run build` first.");
        return;
      }

      const ext = path.extname(filePath).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
        "Cache-Control": ext === ".html" ? "no-store" : "public, max-age=31536000, immutable",
      });
      fs.createReadStream(filePath).pipe(res);
    } catch (err) {
      if (err instanceof HttpError) {
        sendJson(res, err.status, { error: err.message, ...(err.extra ?? {}) });
        return;
      }
      sendJson(res, 400, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to resolve Loadmaster loopback server address.");
  }
  listeningPort = addr.port;

  const baseUrl = `http://127.0.0.1:${addr.port}`;
  return {
    port: addr.port,
    url: baseUrl,
    authUrl: `${baseUrl}/?token=${encodeURIComponent(authToken)}`,
    authToken,
    broadcast,
    async close() {
      for (const client of sseClients) {
        try {
          client.end();
        } catch {
          // ignore
        }
      }
      sseClients.clear();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
