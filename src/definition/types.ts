import type { AuthoringPlaybookId } from "../review/playbooks.js";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export type JsonSchemaObject = {
  [key: string]: JsonValue;
};

export interface PointerBind {
  readonly $bind: string;
}

export interface TemplateBind {
  readonly $template: string;
}

export type BindingValue =
  | JsonPrimitive
  | PointerBind
  | TemplateBind
  | readonly BindingValue[]
  | { readonly [key: string]: BindingValue };

export type ConditionOp =
  | "eq"
  | "neq"
  | "gt"
  | "gte"
  | "lt"
  | "lte"
  | "in"
  | "exists"
  | "truthy"
  | "falsy";

export interface DecisionCondition {
  readonly path: string;
  readonly op: ConditionOp;
  readonly value?: JsonValue;
}

export interface DecisionCase {
  readonly when: DecisionCondition | readonly DecisionCondition[];
  readonly outcome: string;
}

export type StageCategory = "agent" | "sot_review" | "human_gate" | "watch" | "action";

export interface StageMetadata {
  readonly id: string;
  readonly label?: string;
  readonly category?: StageCategory;
}

export interface BaseStateDefinition {
  readonly title?: string;
  readonly description?: string;
  readonly stage?: StageMetadata;
  readonly metadata?: JsonObject;
  readonly maxVisits?: number;
  readonly inputSchema?: JsonSchemaObject;
  readonly outputSchema?: JsonSchemaObject;
}

export interface ActionStateDefinition extends BaseStateDefinition {
  readonly type: "action";
  readonly action: string;
  readonly with?: Readonly<Record<string, BindingValue>>;
  readonly transitions: Readonly<Record<string, string>>;
}

export interface DecisionStateDefinition extends BaseStateDefinition {
  readonly type: "decision";
  readonly cases: readonly DecisionCase[];
  readonly defaultOutcome: string;
  readonly transitions: Readonly<Record<string, string>>;
}

export interface WaitStateDefinition extends BaseStateDefinition {
  readonly type: "wait";
  readonly seconds?: number | BindingValue;
  readonly minutes?: number | BindingValue;
  readonly cron?: string | BindingValue;
  readonly timezone?: string | BindingValue;
  readonly input?: BindingValue;
  readonly transitions: Readonly<Record<string, string>>;
}

export type CheckpointOptionStyle = "primary" | "secondary" | "danger";

export interface CheckpointOption {
  readonly label: string;
  readonly description?: string;
  readonly style?: CheckpointOptionStyle;
}

export interface CheckpointStateDefinition extends BaseStateDefinition {
  readonly type: "checkpoint";
  readonly prompt?: string;
  readonly instructions?: string;
  readonly humanOnly?: boolean;
  readonly options?: Readonly<Record<string, CheckpointOption>>;
  readonly transitions: Readonly<Record<string, string>>;
}

export interface SessionTaskStateDefinition extends BaseStateDefinition {
  readonly type: "session_task";
  readonly instructions: string;
  readonly authoringPlaybook?: AuthoringPlaybookId;
  readonly with?: Readonly<Record<string, BindingValue>>;
  readonly transitions: Readonly<Record<string, string>>;
}

export type AgentPoolReasoningEffort = "low" | "medium" | "high";
export type AgentPoolRemediateOn = "must-fix" | "should-fix";

export interface AgentPoolStateDefinition extends BaseStateDefinition {
  readonly type: "agent_pool";
  readonly instructions: string;
  readonly with?: Readonly<Record<string, BindingValue>>;
  readonly models: readonly string[] | BindingValue;
  readonly specialists: readonly string[] | BindingValue;
  readonly count?: number | BindingValue;
  readonly reasoningEffort?: AgentPoolReasoningEffort;
  readonly remediateOn?: AgentPoolRemediateOn;
  readonly timeoutSeconds?: number;
  readonly transitions: Readonly<Record<string, string>>;
}

export interface SubmachineStateDefinition extends BaseStateDefinition {
  readonly type: "submachine";
  readonly machine: string;
  readonly with?: Readonly<Record<string, BindingValue>>;
  readonly transitions: Readonly<Record<string, string>>;
}

export type TerminalStatus = "succeeded" | "blocked" | "failed";

export interface TerminalStateDefinition extends BaseStateDefinition {
  readonly type: "terminal";
  readonly status: TerminalStatus;
  readonly summary?: string;
  readonly output?: BindingValue;
}

/**
 * Closed v1/v1.1 state union. Adding a new state kind forces compile-time
 * exhaustiveness across parser, validator, audit, diff, interpreter, and
 * React Flow renderer.
 */
export type StateDefinition =
  | ActionStateDefinition
  | DecisionStateDefinition
  | WaitStateDefinition
  | CheckpointStateDefinition
  | SessionTaskStateDefinition
  | AgentPoolStateDefinition
  | SubmachineStateDefinition
  | TerminalStateDefinition;

/**
 * Exhaustive check for states that support per-run stage instruction overrides.
 */
export function supportsStageInstructions(
  state: StateDefinition,
): state is SessionTaskStateDefinition | AgentPoolStateDefinition | CheckpointStateDefinition {
  switch (state.type) {
    case "session_task":
    case "agent_pool":
    case "checkpoint":
      return true;
    case "action":
    case "decision":
    case "wait":
    case "submachine":
    case "terminal":
      return false;
    default: {
      const _exhaustive: never = state;
      return _exhaustive;
    }
  }
}

export interface WorkflowMetadata {
  readonly name: string;
  readonly title?: string;
  readonly version: string;
  readonly description: string;
}

export interface WorkflowLimitsSpec {
  readonly maxTotalVisits?: number;
  readonly timeoutSeconds?: number;
}

export interface StateMachineDefinition {
  readonly apiVersion: "loadmaster/v1";
  readonly kind: "StateMachine";
  readonly metadata: WorkflowMetadata;
  readonly imports?: Readonly<Record<string, string>>;
  readonly inputs: {
    readonly schema: JsonSchemaObject;
  };
  readonly schemas?: Readonly<Record<string, JsonSchemaObject>>;
  readonly limits?: WorkflowLimitsSpec;
  readonly initial: string;
  readonly initialInput?: BindingValue;
  readonly states: Readonly<Record<string, StateDefinition>>;
}

export type DiagnosticSeverity = "error" | "warning";

export interface ValidationDiagnostic {
  readonly severity: DiagnosticSeverity;
  readonly code: string;
  readonly path: string;
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
}

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T; readonly diagnostics: readonly ValidationDiagnostic[] }
  | { readonly ok: false; readonly diagnostics: readonly ValidationDiagnostic[] };

export interface CapabilityAudit {
  readonly workflowName: string;
  readonly version: string;
  readonly summary: string;
  readonly actionsUsed: readonly string[];
  readonly wakesOwningSession: boolean;
  readonly hasSchedulingOrWaits: boolean;
  readonly hasCheckpoints: boolean;
  readonly hasSessionTasks?: boolean;
  readonly hasAgentPools?: boolean;
  readonly submachinesImported: readonly string[];
  readonly maxLoopVisits: number | null;
  readonly terminalStates: readonly { readonly id: string; readonly status: TerminalStatus }[];
  readonly requiredInputs: readonly string[];
  readonly highlights: readonly string[];
  readonly executableActions?: Readonly<Record<string, PinnedActionIdentity>>;
}

export type DiffBadge = "added" | "modified" | "removed" | "unchanged";

export interface StateDiffEntry {
  readonly stateId: string;
  readonly badge: DiffBadge;
  readonly details: readonly string[];
}

export interface SemanticDiff {
  readonly baseRevision: string | null;
  readonly baseVersion: string | null;
  readonly targetVersion: string;
  readonly metadataChanged: boolean;
  readonly inputsSchemaChanged: boolean;
  readonly states: Readonly<Record<string, StateDiffEntry>>;
  readonly summaryLines: readonly string[];
}

export interface PinnedSubmachineEntry {
  readonly alias: string;
  readonly ref: string;
  readonly name: string;
  readonly version: string;
  readonly digest: string;
  readonly yaml: string;
  readonly definition: StateMachineDefinition;
}

export const ENGINE_FORMAT_VERSION = 1 as const;

export interface PinnedDefinitionBundle {
  readonly engineFormatVersion: typeof ENGINE_FORMAT_VERSION;
  readonly bundleDigest: string;
  readonly rootName: string;
  readonly rootVersion: string;
  readonly rootDigest: string;
  readonly rootYaml: string;
  readonly root: StateMachineDefinition;
  readonly submachines: Readonly<Record<string, PinnedSubmachineEntry>>;
  readonly actionIdentities?: Readonly<Record<string, PinnedActionIdentity>>;
}

export interface PinnedActionIdentity {
  readonly pluginId: string;
  readonly version: string;
  readonly digest: string;
  readonly trustMode: "hash" | "directory";
}

export function matchesActionPin(pin: PinnedActionIdentity | undefined, identity: PinnedActionIdentity | undefined): boolean {
  if (!pin || !identity) return pin === identity;
  return pin.pluginId === identity.pluginId && pin.version === identity.version &&
    pin.digest === identity.digest && pin.trustMode === identity.trustMode;
}
