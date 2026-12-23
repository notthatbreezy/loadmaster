/** Public, dependency-free Loadmaster executable action contract, version 1. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };
export type JsonSchema = JsonObject;

export interface ActionManifest {
  readonly apiVersion: "loadmaster/action-plugin/v1";
  readonly id: string;
  readonly version: string;
  readonly description: string;
  readonly actions: readonly {
    readonly name: string;
    readonly description: string;
    readonly inputSchema: JsonSchema;
    readonly outputSchema: JsonSchema;
    readonly outcomes: readonly string[];
  }[];
}

export interface StateSnapshot {
  readonly revision: number;
  readonly value: JsonValue;
}

/** Values are scoped to the owning session, plugin ID and caller's scope key. */
export interface ActionState {
  read(scope: string): Promise<StateSnapshot>;
  /** Compare-and-swap; conflicts throw. A completed visit's writes are deduplicated. */
  write(scope: string, expectedRevision: number, value: JsonValue): Promise<StateSnapshot>;
  /** Requires an engine-recorded successful task after the specified action visit. */
  commitAfterTask(
    scope: string,
    expectedRevision: number,
    value: JsonValue,
    task: { readonly stateId: string; readonly afterVisitKey: string; readonly outcome: string },
  ): Promise<StateSnapshot>;
  /** Halted/paused owners remain active until explicitly cancelled or completed. */
  ownerActive(runId: string): boolean;
}

export interface ActionContext {
  readonly runId: string;
  readonly visitKey: string;
  readonly signal: AbortSignal;
  /** User-local configuration, included in the trust and launch identity. */
  readonly config: JsonObject;
  /** User-local session/plugin directory for private caches; never workspace discovery. */
  readonly dataDirectory: string;
  readonly state: ActionState;
}

export interface ActionResult {
  readonly outcome: string;
  readonly output: JsonValue;
}

/** Export `actions` from one bundled action.mjs; runtime imports need no npm. */
export type ActionHandlers = Readonly<Record<
  string,
  (input: JsonObject, context: ActionContext) => Promise<ActionResult>
>>;
