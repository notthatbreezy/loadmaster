import { createHash } from "node:crypto";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { isPlainObject } from "../definition/schema.js";
import { actionHome, jsonValue, readLocalFile } from "../actions/plugins.js";
import type { ActionState, JsonValue, StateSnapshot } from "../actions/contract.js";
import { atomicWriteFile } from "./catalog.js";
import { withInitializationLock } from "./initialization-lock.js";
import type { TraceStore } from "./trace-store.js";

function hash(value: string): string { return createHash("sha256").update(value).digest("hex"); }
export function actionStateDirectory(home: string, pluginId: string, sessionId: string): string {
  const namespace = createHash("sha256").update(JSON.stringify([sessionId, pluginId])).digest("base64url");
  return join(actionHome(home), "state", namespace);
}
function snapshot(raw: unknown): StateSnapshot {
  if (!isPlainObject(raw) || !Number.isSafeInteger(raw.revision) || typeof raw.revision !== "number" || raw.revision < 0) {
    throw new Error("Invalid persisted plugin state.");
  }
  return { revision: raw.revision, value: jsonValue(raw.value) };
}

export function createActionState(options: {
  home: string; pluginId: string; sessionId: string; runId: string; visitKey: string;
  traceStore: TraceStore; signal: AbortSignal;
  assertIntegrity?: () => void;
}): ActionState {
  const { home, pluginId, sessionId, runId, visitKey, traceStore, signal } = options;
  const root = actionStateDirectory(home, pluginId, sessionId);
  mkdirSync(root, { recursive: true });
  let operation = 0;
  const scopeFile = (scope: string) => {
    if (!scope || scope.length > 2048) throw new Error("Plugin state scope must contain 1-2048 characters.");
    return join(root, `${hash(scope)}.json`);
  };
  const read = async (scope: string): Promise<StateSnapshot> => {
    signal.throwIfAborted();
    options.assertIntegrity?.();
    const file = scopeFile(scope);
    return existsSync(file) ? snapshot(JSON.parse(readLocalFile(file))) : { revision: 0, value: null };
  };
  const write = async (scope: string, expected: number, raw: JsonValue): Promise<StateSnapshot> => {
    const value = jsonValue(raw);
    const receiptId = hash(JSON.stringify([runId, visitKey, operation++]));
    const receiptFile = join(root, `${receiptId}.receipt.json`);
    return withInitializationLock(root, async () => {
      signal.throwIfAborted();
      options.assertIntegrity?.();
      const trace = traceStore.load(runId);
      if (!trace || trace.sessionId !== sessionId || trace.superseded || ["cancelled", "failed", "blocked", "succeeded"].includes(trace.domainStatus)) {
        throw new Error("Inactive or superseded workflow cannot mutate plugin state.");
      }
      if (existsSync(receiptFile)) {
        const receipt: unknown = JSON.parse(readLocalFile(receiptFile));
        if (!isPlainObject(receipt) || receipt.scope !== scope || receipt.expected !== expected || JSON.stringify(receipt.value) !== JSON.stringify(value)) {
          throw new Error("Plugin state replay differs from the recorded mutation.");
        }
        return snapshot(receipt.result);
      }
      const current = await read(scope);
      // Recover an interrupted state publication before its separate receipt was written.
      const file = scopeFile(scope);
      if (existsSync(file)) {
        const saved: unknown = JSON.parse(readLocalFile(file));
        if (isPlainObject(saved) && saved.receiptId === receiptId) {
          if (saved.expected !== expected || JSON.stringify(saved.value) !== JSON.stringify(value)) throw new Error("Interrupted state mutation differs on replay.");
          atomicWriteFile(receiptFile, JSON.stringify({ scope, expected, value, result: current }));
          return current;
        }
      }
      if (!Number.isSafeInteger(expected) || expected >= Number.MAX_SAFE_INTEGER || expected !== current.revision) throw new Error("Plugin state conflict; another visit or watch advanced this scope.");
      signal.throwIfAborted();
      options.assertIntegrity?.();
      const result = { revision: expected + 1, value };
      atomicWriteFile(file, JSON.stringify({ ...result, receiptId, expected }));
      atomicWriteFile(receiptFile, JSON.stringify({ scope, expected, value, result }));
      return result;
    });
  };
  return {
    read, write,
    async commitAfterTask(scope, revision, value, task) {
      const trace = traceStore.load(runId);
      const before = trace?.visits.find((v) => v.visitKey === task.afterVisitKey && v.stateType === "action" && !v.error && v.outcome !== "failure");
      const completed = before && trace?.visits.find((v) => v.seq > before.seq && v.stateType === "session_task" &&
        v.submachinePath === before.submachinePath && v.stateId === task.stateId && v.outcome === task.outcome && !v.error);
      if (!completed || trace?.gateResolutions?.[completed.visitKey]?.outcome !== task.outcome || ["failure", "exhausted", "rejected", "cancelled"].includes(task.outcome)) {
        throw new Error("Cursor commit requires a successfully completed owning-session task after the observed action visit.");
      }
      return write(scope, revision, value);
    },
    ownerActive(owner) {
      const trace = traceStore.load(owner);
      return Boolean(trace && trace.sessionId === sessionId && !trace.superseded && ["running", "paused", "halted"].includes(trace.domainStatus));
    },
  };
}
