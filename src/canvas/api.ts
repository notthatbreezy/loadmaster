import type {
  CapabilityAudit,
  JsonObject,
  StateMachineDefinition,
} from "../definition/types.js";
import type { MergedRunSummary } from "../extension/server.js";
import type { CatalogEntrySummary, ProposedDraft } from "../storage/catalog.js";
import type { RunTraceProjection } from "../storage/trace-store.js";

export type RunSummaryItem = MergedRunSummary;

export interface HostStateResponse {
  readonly sessionId: string;
  readonly workspacePath: string | null;
  readonly ui: {
    readonly activeTab: "run" | "review" | "history";
    readonly selectedRunId: string | null;
    readonly selectedWorkflowName: string | null;
    readonly activeDraft: ProposedDraft | null;
  };
  readonly catalog: readonly CatalogEntrySummary[];
  readonly runs: readonly RunSummaryItem[];
  readonly snapshotSeq?: number;
}

export interface CatalogDetailResponse {
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly bundleDigest: string | null;
  readonly bundleError: string | null;
  readonly updatedAt: string;
  readonly rawYaml: string;
  readonly definition: StateMachineDefinition;
  readonly audit: CapabilityAudit;
}

function getAuthToken(): string {
  if (typeof window === "undefined") return "";
  return new URLSearchParams(window.location.search).get("token") ?? "";
}

export function getEventsUrl(): string {
  const token = getAuthToken();
  return token ? `/api/events?token=${encodeURIComponent(token)}` : "/api/events";
}

export class ApiError extends Error {
  readonly status: number;
  readonly replacedStopped: boolean;

  constructor(message: string, status: number, replacedStopped = false) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.replacedStopped = replacedStopped;
  }
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const token = getAuthToken();
  const res = await fetch(url, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      ...(token ? { "X-Loadmaster-Token": token } : {}),
      ...(init?.headers ?? {}),
    },
  });
  const data = await res.json();
  if (!res.ok) {
    throw new ApiError(
      data?.error ?? `HTTP ${res.status}`,
      res.status,
      data?.replacedStopped === true,
    );
  }
  return data as T;
}

export interface PullRequestHeadResponse {
  readonly ok: true;
  readonly host: string;
  readonly owner: string;
  readonly repo: string;
  readonly prNumber: number;
  readonly canonicalUrl: string;
  readonly headSha: string;
  readonly title: string;
  readonly state: string;
  readonly merged: boolean;
}

export const api = {
  getState: () => fetchJson<HostStateResponse>("/api/state"),
  getCatalogDetail: (name: string) =>
    fetchJson<CatalogDetailResponse>(`/api/catalog/${encodeURIComponent(name)}`),
  updateCatalogMetadata: (
    name: string,
    patch: { title?: string | null; description?: string },
  ) =>
    fetchJson<CatalogDetailResponse>(
      `/api/catalog/${encodeURIComponent(name)}/metadata`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),
  updateDraftMetadata: (
    draftId: string,
    patch: { title?: string | null; description?: string; version?: string },
  ) =>
    fetchJson<{ draft: ProposedDraft }>(
      `/api/drafts/${encodeURIComponent(draftId)}/metadata`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),
  getRunDetail: (runId: string) =>
    fetchJson<{ trace: RunTraceProjection | null; sdkDetail: unknown; snapshotSeq?: number }>(
      `/api/runs/${encodeURIComponent(runId)}`,
    ),
  proposeDraft: (yamlText: string) =>
    fetchJson<{ draft: ProposedDraft }>("/api/drafts/propose", {
      method: "POST",
      body: JSON.stringify({ yamlText }),
    }),
  discardDraft: (draftId: string) =>
    fetchJson<{ draftId: string; discarded: boolean }>(
      `/api/drafts/${encodeURIComponent(draftId)}/discard`,
      {
        method: "POST",
        body: JSON.stringify({}),
      },
    ),
  approveDraft: (
    draftId: string,
    launch: boolean,
    inputs: JsonObject | undefined,
    expectedDigest: string,
    stageInstructionOverrides?: Record<string, string>,
  ) =>
    fetchJson<{
      saved: { name: string; version: string; digest: string };
      launched?: { runId: string; status: string };
    }>("/api/drafts/approve", {
      method: "POST",
      body: JSON.stringify({
        draftId,
        expectedDigest,
        launch,
        inputs,
        ...(stageInstructionOverrides && Object.keys(stageInstructionOverrides).length > 0
          ? { stageInstructionOverrides }
          : {}),
      }),
    }),
  startRun: (
    workflowName: string,
    inputs: JsonObject,
    expectedDigest: string,
    replaceRunId?: string,
    stageInstructionOverrides?: Record<string, string>,
  ) =>
    fetchJson<{ runId: string; status: string; bundleDigest: string }>("/api/runs/start", {
      method: "POST",
      body: JSON.stringify({
        workflowName,
        inputs,
        expectedDigest,
        ...(replaceRunId ? { replaceRunId } : {}),
        ...(stageInstructionOverrides && Object.keys(stageInstructionOverrides).length > 0
          ? { stageInstructionOverrides }
          : {}),
      }),
    }),
  resolveRunGate: (
    runId: string,
    payload: {
      visitKey?: string;
      stageToken?: string;
      stateId?: string;
      outcome: string;
      note?: string;
      output?: JsonObject;
      metadata?: JsonObject;
    },
  ) =>
    fetchJson<{ runId: string; visitKey: string; outcome: string; status: string }>(
      `/api/runs/${encodeURIComponent(runId)}/resolve-gate`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
    ),
  updateStageInstructions: (
    runId: string,
    stateId: string,
    instructions: string | null,
  ) =>
    fetchJson<{
      runId: string;
      stateId: string;
      stageInstructionOverrides: Record<string, string>;
    }>(`/api/runs/${encodeURIComponent(runId)}/stage-instructions`, {
      method: "PATCH",
      body: JSON.stringify({ stateId, instructions }),
    }),
  resumeRun: (runId: string) =>
    fetchJson<{ runId: string; status: string }>(`/api/runs/${encodeURIComponent(runId)}/resume`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  pauseRun: (runId: string) =>
    fetchJson<{ runId: string; paused: boolean }>(`/api/runs/${encodeURIComponent(runId)}/pause`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  cancelRun: (runId: string) =>
    fetchJson<{ runId: string; cancelled: boolean }>(`/api/runs/${encodeURIComponent(runId)}/cancel`, {
      method: "POST",
      body: JSON.stringify({}),
    }),
  getPullRequestHead: (prUrl: string) =>
    fetchJson<PullRequestHeadResponse>(
      `/api/github/pr-head?prUrl=${encodeURIComponent(prUrl)}`,
    ),
  stopSchedule: (runId: string, reason?: string) =>
    fetchJson<{ runId: string; stopped: boolean }>(
      `/api/runs/${encodeURIComponent(runId)}/stop-schedule`,
      {
        method: "POST",
        body: JSON.stringify({ reason }),
      },
    ),
};
