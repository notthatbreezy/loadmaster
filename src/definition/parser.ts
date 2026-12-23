import { createHash } from "node:crypto";
import { parseDocument, LineCounter } from "yaml";
import { computeNextWaitTarget, validateTimezone } from "../scheduling/schedule.js";
import { DEFAULT_ACTION_OUTCOMES, DEFAULT_KNOWN_ACTIONS } from "./builtin-actions.js";
import {
  AUTHORING_PLAYBOOK_IDS,
  isAuthoringPlaybookId,
  type AuthoringPlaybookId,
} from "../review/playbooks.js";
import { compileJsonSchema, isJsonObject } from "./schema.js";
import type {
  ActionStateDefinition,
  AgentPoolReasoningEffort,
  AgentPoolRemediateOn,
  AgentPoolStateDefinition,
  BindingValue,
  CapabilityAudit,
  CheckpointOption,
  CheckpointOptionStyle,
  CheckpointStateDefinition,
  ConditionOp,
  DecisionCase,
  DecisionCondition,
  DecisionStateDefinition,
  DiffBadge,
  JsonObject,
  JsonSchemaObject,
  JsonValue,
  ParseResult,
  PinnedSubmachineEntry,
  SemanticDiff,
  SessionTaskStateDefinition,
  StageCategory,
  StageMetadata,
  StateDefinition,
  StateDiffEntry,
  StateMachineDefinition,
  SubmachineStateDefinition,
  TerminalStateDefinition,
  TerminalStatus,
  ValidationDiagnostic,
  WaitStateDefinition,
} from "./types.js";

const VALID_CONDITION_OPS = new Set<ConditionOp>([
  "eq",
  "neq",
  "gt",
  "gte",
  "lt",
  "lte",
  "in",
  "exists",
  "truthy",
  "falsy",
]);

const VALID_TERMINAL_STATUSES = new Set<TerminalStatus>(["succeeded", "blocked", "failed"]);
const STAGE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const VALID_STAGE_CATEGORIES = new Set<StageCategory>([
  "agent",
  "sot_review",
  "human_gate",
  "watch",
  "action",
]);
const VALID_CHECKPOINT_OPTION_STYLES = new Set<CheckpointOptionStyle>([
  "primary",
  "secondary",
  "danger",
]);
const VALID_AGENT_POOL_REASONING_EFFORTS = new Set<AgentPoolReasoningEffort>([
  "low",
  "medium",
  "high",
]);
const VALID_AGENT_POOL_REMEDIATE_ON = new Set<AgentPoolRemediateOn>(["must-fix", "should-fix"]);
const DISALLOWED_ANTHROPIC_MODEL_RE = /(?:claude|anthropic)/i;
const SAFE_MODEL_ID_RE = /^[\x21-\x7E]{1,100}$/;
const SAFE_SPECIALIST_RE = /^[a-zA-Z0-9][a-zA-Z0-9 _/-]{0,63}$/;
export const MAX_AGENT_POOL_TIMEOUT_SECONDS = 86_400;

export function isDisallowedModel(model: string): boolean {
  const trimmed = model.trim();
  return (
    trimmed.length === 0 ||
    DISALLOWED_ANTHROPIC_MODEL_RE.test(trimmed) ||
    !SAFE_MODEL_ID_RE.test(trimmed)
  );
}

export function isValidSpecialistName(specialist: string): boolean {
  return SAFE_SPECIALIST_RE.test(specialist.trim());
}

export function computeContentDigest(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex").slice(0, 16);
}

export { bumpPatchVersion } from "./version.js";

/**
 * Update metadata.title, metadata.description, and/or metadata.version inside a workflow YAML document
 * while preserving existing comments, formatting, and key order.
 */
export function updateWorkflowYamlMetadata(
  rawYaml: string,
  patch: {
    readonly title?: string | null;
    readonly description?: string;
    readonly version?: string;
  },
): string {
  const doc = parseDocument(rawYaml, { prettyErrors: true });
  if (doc.errors.length > 0) {
    throw new Error(`Cannot update metadata: YAML syntax error (${doc.errors[0]!.message}).`);
  }
  if (patch.title !== undefined) {
    const trimmed = typeof patch.title === "string" ? patch.title.trim() : "";
    if (trimmed.length === 0) {
      doc.deleteIn(["metadata", "title"]);
    } else {
      doc.setIn(["metadata", "title"], trimmed);
    }
  }
  if (patch.description !== undefined) {
    const trimmed = patch.description.trim();
    if (trimmed.length === 0) {
      throw new Error("metadata.description must be a non-empty string.");
    }
    doc.setIn(["metadata", "description"], trimmed);
  }
  if (patch.version !== undefined) {
    const trimmed = patch.version.trim();
    if (trimmed.length === 0) {
      throw new Error("metadata.version must be a non-empty string.");
    }
    doc.setIn(["metadata", "version"], trimmed);
  }
  return doc.toString();
}

/**
 * Parse and validate a Loadmaster YAML state machine with path-accurate diagnostics.
 * Accepts optional knownActionNames to verify every `type: action` references a registered built-in action.
 */
export function parseStateMachineYaml(
  yamlText: string,
  options?: { readonly knownActions?: ReadonlySet<string>; readonly actionOutcomes?: ReadonlyMap<string, ReadonlySet<string>> },
): ParseResult<StateMachineDefinition> {
  const diagnostics: ValidationDiagnostic[] = [];
  const lineCounter = new LineCounter();
  const doc = parseDocument(yamlText, { lineCounter, prettyErrors: true });

  for (const err of doc.errors) {
    const pos = err.pos ? lineCounter.linePos(err.pos[0]) : undefined;
    diagnostics.push({
      severity: "error",
      code: "yaml_syntax_error",
      path: "/",
      message: err.message,
      line: pos?.line,
      column: pos?.col,
    });
  }

  if (diagnostics.length > 0) {
    return { ok: false, diagnostics };
  }

  const raw: unknown = doc.toJS();
  if (!isJsonObject(raw)) {
    return {
      ok: false,
      diagnostics: [
        {
          severity: "error",
          code: "root_not_object",
          path: "/",
          message: "StateMachine YAML root must be a mapping/object.",
        },
      ],
    };
  }

  if (raw.apiVersion !== "loadmaster/v1") {
    diagnostics.push({
      severity: "error",
      code: "invalid_api_version",
      path: "/apiVersion",
      message: `Expected apiVersion "loadmaster/v1", got ${JSON.stringify(raw.apiVersion)}.`,
    });
  }

  if (raw.kind !== "StateMachine") {
    diagnostics.push({
      severity: "error",
      code: "invalid_kind",
      path: "/kind",
      message: `Expected kind "StateMachine", got ${JSON.stringify(raw.kind)}.`,
    });
  }

  // Metadata
  let name = "";
  let title: string | undefined;
  let version = "";
  let description = "";
  if (!isJsonObject(raw.metadata)) {
    diagnostics.push({
      severity: "error",
      code: "missing_metadata",
      path: "/metadata",
      message: "Missing required metadata object (name, version, description).",
    });
  } else {
    if (typeof raw.metadata.name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(raw.metadata.name)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_metadata_name",
        path: "/metadata/name",
        message: "metadata.name must be a lowercase slug matching /^[a-z0-9][a-z0-9_-]{0,63}$/.",
      });
    } else {
      name = raw.metadata.name;
    }

    if (raw.metadata.title !== undefined) {
      if (typeof raw.metadata.title !== "string") {
        diagnostics.push({
          severity: "error",
          code: "invalid_metadata_title",
          path: "/metadata/title",
          message: "metadata.title must be a string when provided.",
        });
      } else if (raw.metadata.title.trim().length > 0) {
        title = raw.metadata.title.trim();
      }
    }

    if (typeof raw.metadata.version !== "string" || raw.metadata.version.trim().length === 0) {
      diagnostics.push({
        severity: "error",
        code: "invalid_metadata_version",
        path: "/metadata/version",
        message: "metadata.version must be a non-empty string (e.g. \"1.0.0\").",
      });
    } else {
      version = raw.metadata.version.trim();
    }

    if (typeof raw.metadata.description !== "string" || raw.metadata.description.trim().length === 0) {
      diagnostics.push({
        severity: "error",
        code: "invalid_metadata_description",
        path: "/metadata/description",
        message: "metadata.description must be a non-empty string.",
      });
    } else {
      description = raw.metadata.description.trim();
    }
  }

  // Named schemas
  const namedSchemas: Record<string, JsonSchemaObject> = {};
  if (raw.schemas !== undefined) {
    if (!isJsonObject(raw.schemas)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_schemas",
        path: "/schemas",
        message: "schemas must be a map of schema names to JSON Schema objects.",
      });
    } else {
      for (const [sName, sVal] of Object.entries(raw.schemas)) {
        if (!isJsonObject(sVal)) {
          diagnostics.push({
            severity: "error",
            code: "invalid_schema_entry",
            path: `/schemas/${sName}`,
            message: `Schema "${sName}" must be a JSON Schema object.`,
          });
        } else {
          namedSchemas[sName] = sVal as JsonSchemaObject;
        }
      }
    }
  }

  // Inputs schema
  let inputsSchema: JsonSchemaObject = { type: "object", properties: {} };
  if (!isJsonObject(raw.inputs) || !isJsonObject(raw.inputs.schema)) {
    diagnostics.push({
      severity: "error",
      code: "missing_inputs_schema",
      path: "/inputs/schema",
      message: "inputs.schema must be a valid JSON Schema object.",
    });
  } else {
    inputsSchema = raw.inputs.schema as JsonSchemaObject;
    const compiled = compileJsonSchema(inputsSchema, namedSchemas);
    if (!compiled.ok) {
      diagnostics.push({
        severity: "error",
        code: "invalid_inputs_schema",
        path: "/inputs/schema",
        message: `Invalid inputs.schema: ${compiled.error}`,
      });
    }
  }

  // Imports
  const imports: Record<string, string> = {};
  if (raw.imports !== undefined) {
    if (!isJsonObject(raw.imports)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_imports",
        path: "/imports",
        message: "imports must be a map of alias -> machine@version.",
      });
    } else {
      for (const [alias, ref] of Object.entries(raw.imports)) {
        if (typeof ref !== "string" || ref.trim().length === 0) {
          diagnostics.push({
            severity: "error",
            code: "invalid_import_ref",
            path: `/imports/${alias}`,
            message: `Import "${alias}" must map to a non-empty machine reference string.`,
          });
        } else {
          imports[alias] = ref.trim();
        }
      }
    }
  }

  // Limits
  let limits: { maxTotalVisits?: number; timeoutSeconds?: number } | undefined;
  if (raw.limits !== undefined) {
    if (!isJsonObject(raw.limits)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_limits",
        path: "/limits",
        message: "limits must be an object.",
      });
    } else {
      limits = {};
      if (raw.limits.maxTotalVisits !== undefined) {
        if (typeof raw.limits.maxTotalVisits !== "number" || !Number.isInteger(raw.limits.maxTotalVisits) || raw.limits.maxTotalVisits < 1) {
          diagnostics.push({
            severity: "error",
            code: "invalid_limit_max_visits",
            path: "/limits/maxTotalVisits",
            message: "limits.maxTotalVisits must be a positive integer.",
          });
        } else {
          limits.maxTotalVisits = raw.limits.maxTotalVisits;
        }
      }
      if (raw.limits.timeoutSeconds !== undefined) {
        if (typeof raw.limits.timeoutSeconds !== "number" || !Number.isFinite(raw.limits.timeoutSeconds) || raw.limits.timeoutSeconds <= 0) {
          diagnostics.push({
            severity: "error",
            code: "invalid_limit_timeout",
            path: "/limits/timeoutSeconds",
            message: "limits.timeoutSeconds must be a positive finite number.",
          });
        } else {
          limits.timeoutSeconds = raw.limits.timeoutSeconds;
        }
      }
    }
  }

  // States
  const states: Record<string, StateDefinition> = {};
  if (!isJsonObject(raw.states) || Object.keys(raw.states).length === 0) {
    diagnostics.push({
      severity: "error",
      code: "missing_states",
      path: "/states",
      message: "states must be a non-empty map of state definitions.",
    });
  } else {
    const effectiveKnownActions = options?.knownActions ?? DEFAULT_KNOWN_ACTIONS;
    for (const [stateId, stateRaw] of Object.entries(raw.states)) {
      const parsed = parseSingleState(
        stateId,
        stateRaw,
        namedSchemas,
        imports,
        effectiveKnownActions,
        diagnostics,
        options?.actionOutcomes,
      );
      if (parsed) {
        states[stateId] = parsed;
      }
    }
  }

  if (raw.initialInput !== undefined) {
    validateBindingTree(raw.initialInput, "/initialInput", diagnostics);
  }

  // Initial state
  let initial = "";
  if (typeof raw.initial !== "string" || raw.initial.trim().length === 0) {
    diagnostics.push({
      severity: "error",
      code: "missing_initial",
      path: "/initial",
      message: "initial must name a state in /states.",
    });
  } else {
    initial = raw.initial.trim();
    if (!states[initial]) {
      diagnostics.push({
        severity: "error",
        code: "unknown_initial_state",
        path: "/initial",
        message: `Initial state "${initial}" does not exist in /states.`,
      });
    }
  }

  // Graph integrity checks: transition targets, terminal existence, reachability
  const stateIds = new Set(Object.keys(states));
  let hasTerminal = false;
  for (const [stateId, state] of Object.entries(states)) {
    if (state.type === "terminal") {
      hasTerminal = true;
      continue;
    }
    const transitions = state.transitions;
    if (Object.keys(transitions).length === 0) {
      diagnostics.push({
        severity: "error",
        code: "missing_transitions",
        path: `/states/${stateId}/transitions`,
        message: `Non-terminal state "${stateId}" must define at least one transition.`,
      });
    }
    for (const [outcome, targetId] of Object.entries(transitions)) {
      if (!stateIds.has(targetId)) {
        diagnostics.push({
          severity: "error",
          code: "unknown_transition_target",
          path: `/states/${stateId}/transitions/${outcome}`,
          message: `Transition "${outcome}" targets unknown state "${targetId}".`,
        });
      }
    }
  }

  if (!hasTerminal && stateIds.size > 0) {
    diagnostics.push({
      severity: "error",
      code: "no_terminal_state",
      path: "/states",
      message: "State machine must define at least one terminal state.",
    });
  }

  // Warn on unreachable states
  if (initial && states[initial]) {
    const visited = new Set<string>();
    const queue = [initial];
    while (queue.length > 0) {
      const curr = queue.shift()!;
      if (visited.has(curr)) continue;
      visited.add(curr);
      const st = states[curr];
      if (!st || st.type === "terminal") continue;
      for (const nextId of Object.values(st.transitions)) {
        if (!visited.has(nextId)) queue.push(nextId);
      }
    }
    for (const stateId of stateIds) {
      if (!visited.has(stateId)) {
        diagnostics.push({
          severity: "warning",
          code: "unreachable_state",
          path: `/states/${stateId}`,
          message: `State "${stateId}" is not reachable from initial state "${initial}".`,
        });
      }
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === "error");
  if (hasErrors) {
    return { ok: false, diagnostics };
  }

  const definition: StateMachineDefinition = {
    apiVersion: "loadmaster/v1",
    kind: "StateMachine",
    metadata: {
      name,
      ...(title ? { title } : {}),
      version,
      description,
    },
    ...(Object.keys(imports).length > 0 ? { imports } : {}),
    inputs: { schema: inputsSchema },
    ...(Object.keys(namedSchemas).length > 0 ? { schemas: namedSchemas } : {}),
    ...(limits ? { limits } : {}),
    initial,
    ...(raw.initialInput !== undefined ? { initialInput: raw.initialInput as BindingValue } : {}),
    states,
  };

  return { ok: true, value: definition, diagnostics };
}

function parseSingleState(
  stateId: string,
  raw: unknown,
  namedSchemas: Readonly<Record<string, JsonSchemaObject>>,
  imports: Readonly<Record<string, string>>,
  knownActions: ReadonlySet<string> | undefined,
  diagnostics: ValidationDiagnostic[],
  actionOutcomes: ReadonlyMap<string, ReadonlySet<string>> = DEFAULT_ACTION_OUTCOMES,
): StateDefinition | null {
  const basePath = `/states/${stateId}`;
  if (!isJsonObject(raw)) {
    diagnostics.push({
      severity: "error",
      code: "invalid_state",
      path: basePath,
      message: `State "${stateId}" must be an object.`,
    });
    return null;
  }

  let title: string | undefined;
  if (raw.title !== undefined) {
    if (typeof raw.title !== "string" || raw.title.trim().length === 0) {
      diagnostics.push({
        severity: "error",
        code: "invalid_state_title",
        path: `${basePath}/title`,
        message: "State title must be a non-empty string.",
      });
    } else {
      title = raw.title.trim();
    }
  }

  const description = typeof raw.description === "string" ? raw.description : undefined;

  let stage: StageMetadata | undefined;
  if (raw.stage !== undefined) {
    if (!isJsonObject(raw.stage)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_stage",
        path: `${basePath}/stage`,
        message: "stage must be an object with a valid id.",
      });
    } else {
      const stageId = typeof raw.stage.id === "string" ? raw.stage.id.trim() : "";
      if (!STAGE_ID_RE.test(stageId)) {
        diagnostics.push({
          severity: "error",
          code: "invalid_stage_id",
          path: `${basePath}/stage/id`,
          message: `stage.id must match ${STAGE_ID_RE.source}.`,
        });
      }
      let stageLabel: string | undefined;
      if (raw.stage.label !== undefined) {
        if (typeof raw.stage.label !== "string" || raw.stage.label.trim().length === 0) {
          diagnostics.push({
            severity: "error",
            code: "invalid_stage_label",
            path: `${basePath}/stage/label`,
            message: "stage.label must be a non-empty string.",
          });
        } else {
          stageLabel = raw.stage.label.trim();
        }
      }
      let stageCategory: StageCategory | undefined;
      if (raw.stage.category !== undefined) {
        if (
          typeof raw.stage.category !== "string" ||
          !VALID_STAGE_CATEGORIES.has(raw.stage.category as StageCategory)
        ) {
          diagnostics.push({
            severity: "error",
            code: "invalid_stage_category",
            path: `${basePath}/stage/category`,
            message: `stage.category must be one of: ${[...VALID_STAGE_CATEGORIES].join(", ")}.`,
          });
        } else {
          stageCategory = raw.stage.category as StageCategory;
        }
      }
      if (STAGE_ID_RE.test(stageId)) {
        stage = {
          id: stageId,
          ...(stageLabel !== undefined ? { label: stageLabel } : {}),
          ...(stageCategory !== undefined ? { category: stageCategory } : {}),
        };
      }
    }
  }

  let metadata: JsonObject | undefined;
  if (raw.metadata !== undefined) {
    if (!isJsonObject(raw.metadata)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_state_metadata",
        path: `${basePath}/metadata`,
        message: "State metadata must be a plain JSON object.",
      });
    } else {
      metadata = raw.metadata;
    }
  }

  let maxVisits: number | undefined;
  if (raw.maxVisits !== undefined) {
    if (typeof raw.maxVisits !== "number" || !Number.isInteger(raw.maxVisits) || raw.maxVisits < 1) {
      diagnostics.push({
        severity: "error",
        code: "invalid_max_visits",
        path: `${basePath}/maxVisits`,
        message: "maxVisits must be a positive integer.",
      });
    } else {
      maxVisits = raw.maxVisits;
    }
  }

  let inputSchema: JsonSchemaObject | undefined;
  if (raw.inputSchema !== undefined) {
    if (!isJsonObject(raw.inputSchema)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_state_input_schema",
        path: `${basePath}/inputSchema`,
        message: "inputSchema must be a JSON Schema object.",
      });
    } else {
      const c = compileJsonSchema(raw.inputSchema as JsonSchemaObject, namedSchemas);
      if (!c.ok) {
        diagnostics.push({
          severity: "error",
          code: "invalid_state_input_schema",
          path: `${basePath}/inputSchema`,
          message: c.error,
        });
      } else {
        inputSchema = raw.inputSchema as JsonSchemaObject;
      }
    }
  }

  let outputSchema: JsonSchemaObject | undefined;
  if (raw.outputSchema !== undefined) {
    if (!isJsonObject(raw.outputSchema)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_state_output_schema",
        path: `${basePath}/outputSchema`,
        message: "outputSchema must be a JSON Schema object.",
      });
    } else {
      const c = compileJsonSchema(raw.outputSchema as JsonSchemaObject, namedSchemas);
      if (!c.ok) {
        diagnostics.push({
          severity: "error",
          code: "invalid_state_output_schema",
          path: `${basePath}/outputSchema`,
          message: c.error,
        });
      } else {
        outputSchema = raw.outputSchema as JsonSchemaObject;
      }
    }
  }

  const baseFields = {
    ...(title !== undefined ? { title } : {}),
    ...(description !== undefined ? { description } : {}),
    ...(stage !== undefined ? { stage } : {}),
    ...(metadata !== undefined ? { metadata } : {}),
    ...(maxVisits !== undefined ? { maxVisits } : {}),
    ...(inputSchema !== undefined ? { inputSchema } : {}),
    ...(outputSchema !== undefined ? { outputSchema } : {}),
  };

  const stateType = raw.type;
  switch (stateType) {
    case "action": {
      if (typeof raw.action !== "string" || raw.action.trim().length === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_action_name",
          path: `${basePath}/action`,
          message: `Action state "${stateId}" must specify a non-empty "action" name.`,
        });
        return null;
      }
      const actionName = raw.action.trim();
      if (knownActions && !knownActions.has(actionName)) {
        diagnostics.push({
          severity: "error",
          code: "unknown_action",
          path: `${basePath}/action`,
          message: `Unknown or untrusted action "${actionName}". Install and approve executable plugins locally before use.`,
        });
      }
      const transitions = parseTransitions(raw.transitions, `${basePath}/transitions`, diagnostics);
      const allowedOutcomes = actionOutcomes.get(actionName);
      if (allowedOutcomes) {
        for (const outcomeKey of Object.keys(transitions)) {
          if (outcomeKey !== "exhausted" && !allowedOutcomes.has(outcomeKey)) {
            diagnostics.push({
              severity: "error",
              code: "unknown_action_outcome",
              path: `${basePath}/transitions/${outcomeKey}`,
              message: `Action "${actionName}" does not emit outcome "${outcomeKey}". Allowed outcomes: ${[...allowedOutcomes].join(", ")}.`,
            });
          }
        }
      }
      if (raw.with !== undefined) {
        if (!isJsonObject(raw.with)) {
          diagnostics.push({
            severity: "error",
            code: "invalid_action_with",
            path: `${basePath}/with`,
            message: `Action state "${stateId}" "with" must be an object.`,
          });
        } else {
          validateBindingTree(raw.with, `${basePath}/with`, diagnostics);
        }
      }
      const withMap = isJsonObject(raw.with)
        ? (raw.with as Readonly<Record<string, BindingValue>>)
        : undefined;
      const result: ActionStateDefinition = {
        ...baseFields,
        type: "action",
        action: actionName,
        ...(withMap ? { with: withMap } : {}),
        transitions,
      };
      return result;
    }

    case "decision": {
      const cases = parseDecisionCases(raw.cases, `${basePath}/cases`, diagnostics);
      const defaultOutcome =
        typeof raw.defaultOutcome === "string" ? raw.defaultOutcome.trim() : "";
      if (defaultOutcome.length === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_default_outcome",
          path: `${basePath}/defaultOutcome`,
          message: `Decision state "${stateId}" must specify a non-empty defaultOutcome.`,
        });
      }
      const transitions = parseTransitions(raw.transitions, `${basePath}/transitions`, diagnostics);
      for (let i = 0; i < cases.length; i += 1) {
        const c = cases[i]!;
        if (!transitions[c.outcome]) {
          diagnostics.push({
            severity: "error",
            code: "unmapped_decision_outcome",
            path: `${basePath}/cases/${i}/outcome`,
            message: `Decision case outcome "${c.outcome}" has no matching edge in ${basePath}/transitions.`,
          });
        }
      }
      if (defaultOutcome.length > 0 && !transitions[defaultOutcome]) {
        diagnostics.push({
          severity: "error",
          code: "unmapped_decision_outcome",
          path: `${basePath}/defaultOutcome`,
          message: `Decision defaultOutcome "${defaultOutcome}" has no matching edge in ${basePath}/transitions.`,
        });
      }
      const result: DecisionStateDefinition = {
        ...baseFields,
        type: "decision",
        cases,
        defaultOutcome: defaultOutcome || "default",
        transitions,
      };
      return result;
    }

    case "wait": {
      const hasSeconds = raw.seconds !== undefined;
      const hasMinutes = raw.minutes !== undefined;
      const hasCron = raw.cron !== undefined;
      const modeCount = (hasSeconds ? 1 : 0) + (hasMinutes ? 1 : 0) + (hasCron ? 1 : 0);
      if (modeCount === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_wait_schedule",
          path: basePath,
          message: `Wait state "${stateId}" must specify one of "seconds", "minutes", or "cron".`,
        });
      }
      if (modeCount > 1) {
        diagnostics.push({
          severity: "error",
          code: "ambiguous_wait_schedule",
          path: basePath,
          message: `Wait state "${stateId}" cannot specify more than one of "seconds", "minutes", or "cron".`,
        });
      }
      if (hasSeconds) {
        validateBindingTree(raw.seconds, `${basePath}/seconds`, diagnostics);
        if (!isDynamicBindingExpr(raw.seconds)) {
          if (typeof raw.seconds !== "number" || !Number.isFinite(raw.seconds) || raw.seconds < 0) {
            diagnostics.push({
              severity: "error",
              code: "invalid_wait_seconds",
              path: `${basePath}/seconds`,
              message: `Wait "seconds" must be a non-negative finite number or a $bind/$template expression.`,
            });
          }
        }
      }
      if (hasMinutes) {
        validateBindingTree(raw.minutes, `${basePath}/minutes`, diagnostics);
        if (!isDynamicBindingExpr(raw.minutes)) {
          if (typeof raw.minutes !== "number" || !Number.isFinite(raw.minutes) || raw.minutes < 0) {
            diagnostics.push({
              severity: "error",
              code: "invalid_wait_minutes",
              path: `${basePath}/minutes`,
              message: `Wait "minutes" must be a non-negative finite number or a $bind/$template expression.`,
            });
          }
        }
      }
      if (raw.timezone !== undefined) {
        validateBindingTree(raw.timezone, `${basePath}/timezone`, diagnostics);
        if (!isDynamicBindingExpr(raw.timezone)) {
          if (typeof raw.timezone !== "string" || !validateTimezone(raw.timezone.trim())) {
            diagnostics.push({
              severity: "error",
              code: "invalid_wait_timezone",
              path: `${basePath}/timezone`,
              message: `Wait "timezone" must be a valid IANA timezone string or a $bind/$template expression.`,
            });
          }
        }
      }
      if (hasCron) {
        validateBindingTree(raw.cron, `${basePath}/cron`, diagnostics);
        if (!isDynamicBindingExpr(raw.cron)) {
          if (typeof raw.cron !== "string") {
            diagnostics.push({
              severity: "error",
              code: "invalid_wait_cron",
              path: `${basePath}/cron`,
              message: `Wait "cron" must be a 5-field cron string or a $bind/$template expression.`,
            });
          } else {
            const tzLiteral =
              typeof raw.timezone === "string" && !isDynamicBindingExpr(raw.timezone)
                ? raw.timezone
                : undefined;
            const check = computeNextWaitTarget({ cron: raw.cron, timezone: tzLiteral });
            if (!check.ok) {
              diagnostics.push({
                severity: "error",
                code: "invalid_wait_cron",
                path: `${basePath}/cron`,
                message: check.error,
              });
            }
          }
        }
      }
      if (raw.input !== undefined) {
        validateBindingTree(raw.input, `${basePath}/input`, diagnostics);
      }
      const transitions = parseTransitions(raw.transitions, `${basePath}/transitions`, diagnostics);
      const result: WaitStateDefinition = {
        ...baseFields,
        type: "wait",
        ...(hasSeconds ? { seconds: raw.seconds as number | BindingValue } : {}),
        ...(hasMinutes ? { minutes: raw.minutes as number | BindingValue } : {}),
        ...(hasCron ? { cron: raw.cron as string | BindingValue } : {}),
        ...(raw.timezone !== undefined ? { timezone: raw.timezone as string | BindingValue } : {}),
        ...(raw.input !== undefined ? { input: raw.input as BindingValue } : {}),
        transitions,
      };
      return result;
    }

    case "checkpoint": {
      const transitions = parseTransitions(raw.transitions, `${basePath}/transitions`, diagnostics);
      const nonControlOutcomes = Object.keys(transitions).filter(
        (k) => k !== "failure" && k !== "exhausted" && k.trim().length > 0,
      );
      if (nonControlOutcomes.length === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_checkpoint_outcomes",
          path: `${basePath}/transitions`,
          message: `Checkpoint state "${stateId}" must define at least one non-failure/non-exhausted outcome transition.`,
        });
      }

      let instructions: string | undefined;
      if (raw.instructions !== undefined) {
        if (typeof raw.instructions !== "string" || raw.instructions.trim().length === 0) {
          diagnostics.push({
            severity: "error",
            code: "invalid_checkpoint_instructions",
            path: `${basePath}/instructions`,
            message: `Checkpoint state "${stateId}" instructions must be a non-empty string.`,
          });
        } else {
          instructions = raw.instructions;
        }
      }

      let options: Record<string, CheckpointOption> | undefined;
      if (raw.options !== undefined) {
        if (!isJsonObject(raw.options)) {
          diagnostics.push({
            severity: "error",
            code: "invalid_checkpoint_options",
            path: `${basePath}/options`,
            message: `Checkpoint state "${stateId}" options must be a map of outcome -> option config.`,
          });
        } else {
          options = {};
          for (const [optOutcome, optVal] of Object.entries(raw.options)) {
            if (!transitions[optOutcome]) {
              diagnostics.push({
                severity: "error",
                code: "unknown_checkpoint_option_outcome",
                path: `${basePath}/options/${optOutcome}`,
                message: `Checkpoint option "${optOutcome}" does not match any outcome in ${basePath}/transitions.`,
              });
            }
            if (!isJsonObject(optVal) || typeof optVal.label !== "string" || optVal.label.trim().length === 0) {
              diagnostics.push({
                severity: "error",
                code: "invalid_checkpoint_option",
                path: `${basePath}/options/${optOutcome}`,
                message: `Checkpoint option "${optOutcome}" must be an object with a non-empty string "label".`,
              });
              continue;
            }
            let style: CheckpointOptionStyle | undefined;
            if (optVal.style !== undefined) {
              if (
                typeof optVal.style !== "string" ||
                !VALID_CHECKPOINT_OPTION_STYLES.has(optVal.style as CheckpointOptionStyle)
              ) {
                diagnostics.push({
                  severity: "error",
                  code: "invalid_checkpoint_option_style",
                  path: `${basePath}/options/${optOutcome}/style`,
                  message: `Checkpoint option style must be one of: primary, secondary, danger.`,
                });
              } else {
                style = optVal.style as CheckpointOptionStyle;
              }
            }
            options[optOutcome] = {
              label: optVal.label.trim(),
              ...(typeof optVal.description === "string" && optVal.description.trim().length > 0
                ? { description: optVal.description.trim() }
                : {}),
              ...(style !== undefined ? { style } : {}),
            };
          }
        }
      }

      let humanOnly: boolean | undefined;
      if (raw.humanOnly !== undefined) {
        if (typeof raw.humanOnly !== "boolean") {
          diagnostics.push({
            severity: "error",
            code: "invalid_checkpoint_human_only",
            path: `${basePath}/humanOnly`,
            message: `Checkpoint state "${stateId}" humanOnly must be a boolean.`,
          });
        } else {
          humanOnly = raw.humanOnly;
        }
      }

      const result: CheckpointStateDefinition = {
        ...baseFields,
        type: "checkpoint",
        ...(typeof raw.prompt === "string" ? { prompt: raw.prompt } : {}),
        ...(instructions !== undefined ? { instructions } : {}),
        ...(humanOnly !== undefined ? { humanOnly } : {}),
        ...(options !== undefined ? { options } : {}),
        transitions,
      };
      return result;
    }

    case "session_task": {
      if (typeof raw.instructions !== "string" || raw.instructions.trim().length === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_session_task_instructions",
          path: `${basePath}/instructions`,
          message: `Session task state "${stateId}" must specify non-empty "instructions".`,
        });
      }
      if (raw.with !== undefined) {
        if (!isJsonObject(raw.with)) {
          diagnostics.push({
            severity: "error",
            code: "invalid_session_task_with",
            path: `${basePath}/with`,
            message: `Session task state "${stateId}" "with" must be an object.`,
          });
        } else {
          validateBindingTree(raw.with, `${basePath}/with`, diagnostics);
        }
      }
      const transitions = parseTransitions(raw.transitions, `${basePath}/transitions`, diagnostics);
      const nonControlOutcomes = Object.keys(transitions).filter(
        (k) => k !== "failure" && k !== "exhausted" && k.trim().length > 0,
      );
      if (nonControlOutcomes.length === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_session_task_outcomes",
          path: `${basePath}/transitions`,
          message: `Session task state "${stateId}" must define at least one non-failure/non-exhausted outcome transition (e.g. "completed").`,
        });
      }
      let authoringPlaybook: AuthoringPlaybookId | undefined;
      if (raw.authoringPlaybook !== undefined) {
        if (!isAuthoringPlaybookId(raw.authoringPlaybook)) {
          diagnostics.push({
            severity: "error",
            code: "invalid_session_task_authoring_playbook",
            path: `${basePath}/authoringPlaybook`,
            message: `Session task state "${stateId}" "authoringPlaybook" must be one of: ${AUTHORING_PLAYBOOK_IDS.join(", ")}.`,
          });
        } else {
          authoringPlaybook = raw.authoringPlaybook;
        }
      }
      const withMap = isJsonObject(raw.with)
        ? (raw.with as Readonly<Record<string, BindingValue>>)
        : undefined;
      const result: SessionTaskStateDefinition = {
        ...baseFields,
        type: "session_task",
        instructions: typeof raw.instructions === "string" ? raw.instructions : "",
        ...(authoringPlaybook ? { authoringPlaybook } : {}),
        ...(withMap ? { with: withMap } : {}),
        transitions,
      };
      return result;
    }

    case "agent_pool": {
      if (typeof raw.instructions !== "string" || raw.instructions.trim().length === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_agent_pool_instructions",
          path: `${basePath}/instructions`,
          message: `Agent pool state "${stateId}" must specify non-empty "instructions".`,
        });
      }
      if (raw.with !== undefined) {
        if (!isJsonObject(raw.with)) {
          diagnostics.push({
            severity: "error",
            code: "invalid_agent_pool_with",
            path: `${basePath}/with`,
            message: `Agent pool state "${stateId}" "with" must be an object.`,
          });
        } else {
          validateBindingTree(raw.with, `${basePath}/with`, diagnostics);
        }
      }

      // models: non-empty string[] or $bind expression; reject Anthropic (claude-*) models statically
      let modelsVal: readonly string[] | BindingValue = [];
      if (raw.models === undefined) {
        diagnostics.push({
          severity: "error",
          code: "missing_agent_pool_models",
          path: `${basePath}/models`,
          message: `Agent pool state "${stateId}" must specify "models" (string[] or $bind).`,
        });
      } else if (isDynamicBindingExpr(raw.models)) {
        validateBindingTree(raw.models, `${basePath}/models`, diagnostics);
        modelsVal = raw.models as BindingValue;
      } else if (Array.isArray(raw.models) && raw.models.length > 0 && raw.models.every((m) => typeof m === "string" && m.trim().length > 0)) {
        const cleaned = (raw.models as string[]).map((m) => m.trim());
        for (let i = 0; i < cleaned.length; i += 1) {
          if (isDisallowedModel(cleaned[i]!)) {
            diagnostics.push({
              severity: "error",
              code: "disallowed_agent_pool_model",
              path: `${basePath}/models/${i}`,
              message: `Disallowed Anthropic model "${cleaned[i]}" in agent_pool "${stateId}". Background worker pools must use non-Anthropic models.`,
            });
          }
        }
        modelsVal = cleaned;
      } else {
        diagnostics.push({
          severity: "error",
          code: "invalid_agent_pool_models",
          path: `${basePath}/models`,
          message: `Agent pool "models" must be a non-empty array of model ID strings or a $bind expression.`,
        });
      }

      // specialists: non-empty string[] or $bind expression
      let specialistsVal: readonly string[] | BindingValue = [];
      if (raw.specialists === undefined) {
        diagnostics.push({
          severity: "error",
          code: "missing_agent_pool_specialists",
          path: `${basePath}/specialists`,
          message: `Agent pool state "${stateId}" must specify "specialists" (string[] or $bind).`,
        });
      } else if (isDynamicBindingExpr(raw.specialists)) {
        validateBindingTree(raw.specialists, `${basePath}/specialists`, diagnostics);
        specialistsVal = raw.specialists as BindingValue;
      } else if (
        Array.isArray(raw.specialists) &&
        raw.specialists.length > 0 &&
        raw.specialists.every((s) => typeof s === "string" && s.trim().length > 0)
      ) {
        const cleaned = (raw.specialists as string[]).map((s) => s.trim());
        for (let i = 0; i < cleaned.length; i += 1) {
          if (!isValidSpecialistName(cleaned[i]!)) {
            diagnostics.push({
              severity: "error",
              code: "invalid_agent_pool_specialist",
              path: `${basePath}/specialists/${i}`,
              message: `Invalid specialist "${cleaned[i]}" in agent_pool "${stateId}". Specialist names must match ^[a-zA-Z0-9][a-zA-Z0-9 _/-]{0,63}$.`,
            });
          }
        }
        specialistsVal = cleaned;
      } else {
        diagnostics.push({
          severity: "error",
          code: "invalid_agent_pool_specialists",
          path: `${basePath}/specialists`,
          message: `Agent pool "specialists" must be a non-empty array of strings or a $bind expression.`,
        });
      }

      // count: optional integer 1..6 or $bind
      let countVal: number | BindingValue | undefined;
      if (raw.count !== undefined) {
        if (isDynamicBindingExpr(raw.count)) {
          validateBindingTree(raw.count, `${basePath}/count`, diagnostics);
          countVal = raw.count as BindingValue;
        } else if (
          typeof raw.count === "number" &&
          Number.isInteger(raw.count) &&
          raw.count >= 1 &&
          raw.count <= 6
        ) {
          countVal = raw.count;
        } else {
          diagnostics.push({
            severity: "error",
            code: "invalid_agent_pool_count",
            path: `${basePath}/count`,
            message: `Agent pool "count" must be an integer between 1 and 6 or a $bind expression.`,
          });
        }
      }

      let reasoningEffort: AgentPoolReasoningEffort | undefined;
      if (raw.reasoningEffort !== undefined) {
        if (
          typeof raw.reasoningEffort !== "string" ||
          !VALID_AGENT_POOL_REASONING_EFFORTS.has(raw.reasoningEffort as AgentPoolReasoningEffort)
        ) {
          diagnostics.push({
            severity: "error",
            code: "invalid_agent_pool_reasoning_effort",
            path: `${basePath}/reasoningEffort`,
            message: `Agent pool "reasoningEffort" must be one of: low, medium, high.`,
          });
        } else {
          reasoningEffort = raw.reasoningEffort as AgentPoolReasoningEffort;
        }
      }

      let remediateOn: AgentPoolRemediateOn | undefined;
      if (raw.remediateOn !== undefined) {
        if (
          typeof raw.remediateOn !== "string" ||
          !VALID_AGENT_POOL_REMEDIATE_ON.has(raw.remediateOn as AgentPoolRemediateOn)
        ) {
          diagnostics.push({
            severity: "error",
            code: "invalid_agent_pool_remediate_on",
            path: `${basePath}/remediateOn`,
            message: `Agent pool "remediateOn" must be "must-fix" or "should-fix".`,
          });
        } else {
          remediateOn = raw.remediateOn as AgentPoolRemediateOn;
        }
      }

      let timeoutSeconds: number | undefined;
      if (raw.timeoutSeconds !== undefined) {
        if (
          typeof raw.timeoutSeconds !== "number" ||
          !Number.isFinite(raw.timeoutSeconds) ||
          raw.timeoutSeconds <= 0 ||
          raw.timeoutSeconds > MAX_AGENT_POOL_TIMEOUT_SECONDS
        ) {
          diagnostics.push({
            severity: "error",
            code: "invalid_agent_pool_timeout",
            path: `${basePath}/timeoutSeconds`,
            message: `Agent pool "timeoutSeconds" must be a positive finite number <= ${MAX_AGENT_POOL_TIMEOUT_SECONDS}.`,
          });
        } else {
          timeoutSeconds = raw.timeoutSeconds;
        }
      }

      const transitions = parseTransitions(raw.transitions, `${basePath}/transitions`, diagnostics);
      const hasBothReviewBranches = Boolean(transitions.clean && transitions.needs_remediation);
      const hasCompleted = Boolean(transitions.completed);
      if (!hasBothReviewBranches && !hasCompleted) {
        diagnostics.push({
          severity: "error",
          code: "invalid_agent_pool_transitions",
          path: `${basePath}/transitions`,
          message: `Agent pool state "${stateId}" transitions must declare both "clean" and "needs_remediation", or "completed".`,
        });
      }

      const withMap = isJsonObject(raw.with)
        ? (raw.with as Readonly<Record<string, BindingValue>>)
        : undefined;
      const result: AgentPoolStateDefinition = {
        ...baseFields,
        type: "agent_pool",
        instructions: typeof raw.instructions === "string" ? raw.instructions : "",
        ...(withMap ? { with: withMap } : {}),
        models: modelsVal,
        specialists: specialistsVal,
        ...(countVal !== undefined ? { count: countVal } : {}),
        ...(reasoningEffort !== undefined ? { reasoningEffort } : {}),
        ...(remediateOn !== undefined ? { remediateOn } : {}),
        ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
        transitions,
      };
      return result;
    }

    case "submachine": {
      if (typeof raw.machine !== "string" || raw.machine.trim().length === 0) {
        diagnostics.push({
          severity: "error",
          code: "missing_submachine_ref",
          path: `${basePath}/machine`,
          message: `Submachine state "${stateId}" must specify "machine" (an import alias or name@version).`,
        });
        return null;
      }
      const machine = raw.machine.trim();
      if (!imports[machine] && !machine.includes("@")) {
        diagnostics.push({
          severity: "error",
          code: "unknown_submachine_import",
          path: `${basePath}/machine`,
          message: `Submachine "${machine}" is not declared in /imports and is not a versioned ref (name@version).`,
        });
      }
      if (raw.with !== undefined) {
        if (!isJsonObject(raw.with)) {
          diagnostics.push({
            severity: "error",
            code: "invalid_submachine_with",
            path: `${basePath}/with`,
            message: `Submachine state "${stateId}" "with" must be an object.`,
          });
        } else {
          validateBindingTree(raw.with, `${basePath}/with`, diagnostics);
        }
      }
      const transitions = parseTransitions(raw.transitions, `${basePath}/transitions`, diagnostics);
      const withMap = isJsonObject(raw.with)
        ? (raw.with as Readonly<Record<string, BindingValue>>)
        : undefined;
      const result: SubmachineStateDefinition = {
        ...baseFields,
        type: "submachine",
        machine,
        ...(withMap ? { with: withMap } : {}),
        transitions,
      };
      return result;
    }

    case "terminal": {
      const status = raw.status;
      if (typeof status !== "string" || !VALID_TERMINAL_STATUSES.has(status as TerminalStatus)) {
        diagnostics.push({
          severity: "error",
          code: "invalid_terminal_status",
          path: `${basePath}/status`,
          message: `Terminal state "${stateId}" status must be "succeeded", "blocked", or "failed".`,
        });
        return null;
      }
      if (raw.output !== undefined) {
        validateBindingTree(raw.output, `${basePath}/output`, diagnostics);
      }
      const result: TerminalStateDefinition = {
        ...baseFields,
        type: "terminal",
        status: status as TerminalStatus,
        ...(typeof raw.summary === "string" ? { summary: raw.summary } : {}),
        ...(raw.output !== undefined ? { output: raw.output as BindingValue } : {}),
      };
      return result;
    }

    default:
      diagnostics.push({
        severity: "error",
        code: "invalid_state_type",
        path: `${basePath}/type`,
        message: `Unsupported state type ${JSON.stringify(stateType)}. Valid types: action, decision, wait, checkpoint, session_task, agent_pool, submachine, terminal.`,
      });
      return null;
  }
}

function parseTransitions(
  raw: unknown,
  path: string,
  diagnostics: ValidationDiagnostic[],
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!isJsonObject(raw)) {
    diagnostics.push({
      severity: "error",
      code: "invalid_transitions",
      path,
      message: "transitions must be a map of outcome -> targetStateId.",
    });
    return out;
  }
  for (const [outcome, target] of Object.entries(raw)) {
    if (typeof target !== "string" || target.trim().length === 0) {
      diagnostics.push({
        severity: "error",
        code: "invalid_transition_target",
        path: `${path}/${outcome}`,
        message: `Transition "${outcome}" must map to a non-empty target state ID.`,
      });
    } else {
      out[outcome] = target.trim();
    }
  }
  return out;
}

function parseDecisionCases(
  raw: unknown,
  path: string,
  diagnostics: ValidationDiagnostic[],
): DecisionCase[] {
  if (!Array.isArray(raw)) {
    diagnostics.push({
      severity: "error",
      code: "invalid_decision_cases",
      path,
      message: "Decision state cases must be an array.",
    });
    return [];
  }
  const result: DecisionCase[] = [];
  raw.forEach((item, idx) => {
    const itemPath = `${path}/${idx}`;
    if (!isJsonObject(item) || typeof item.outcome !== "string") {
      diagnostics.push({
        severity: "error",
        code: "invalid_decision_case",
        path: itemPath,
        message: "Each decision case must have a 'when' condition and string 'outcome'.",
      });
      return;
    }
    const whenRaw = item.when;
    const rawConds = Array.isArray(whenRaw) ? whenRaw : [whenRaw];
    const conds: DecisionCondition[] = [];
    for (const c of rawConds) {
      if (!isJsonObject(c) || typeof c.path !== "string" || typeof c.op !== "string" || !VALID_CONDITION_OPS.has(c.op as ConditionOp)) {
        diagnostics.push({
          severity: "error",
          code: "invalid_decision_condition",
          path: `${itemPath}/when`,
          message: `Condition must have string 'path' and valid 'op' (${[...VALID_CONDITION_OPS].join(", ")}).`,
        });
        continue;
      }
      conds.push({
        path: c.path,
        op: c.op as ConditionOp,
        ...(c.value !== undefined ? { value: c.value } : {}),
      });
    }
    result.push({
      when: conds.length === 1 ? conds[0]! : conds,
      outcome: item.outcome,
    });
  });
  return result;
}

function isDynamicBindingExpr(val: unknown): boolean {
  if (typeof val === "string" && val.includes("${")) return true;
  if (isJsonObject(val)) {
    const keys = Object.keys(val);
    if (keys.length === 1 && (keys[0] === "$bind" || keys[0] === "$template")) return true;
  }
  return false;
}

function validateBindingTree(
  val: unknown,
  path: string,
  diagnostics: ValidationDiagnostic[],
): void {
  if (val === null || typeof val === "boolean" || typeof val === "string") return;
  if (typeof val === "number") {
    if (!Number.isFinite(val)) {
      diagnostics.push({
        severity: "error",
        code: "invalid_binding_value",
        path,
        message: "Binding value must be a finite JSON number.",
      });
    }
    return;
  }
  if (Array.isArray(val)) {
    val.forEach((item, idx) => validateBindingTree(item, `${path}/${idx}`, diagnostics));
    return;
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (keys.includes("$bind") || keys.includes("$template")) {
      if (keys.length !== 1) {
        diagnostics.push({
          severity: "error",
          code: "malformed_binding_object",
          path,
          message: `Binding object at ${path} cannot mix "$bind"/"$template" with sibling keys (${keys.join(", ")}).`,
        });
        return;
      }
      const key = keys[0]!;
      if (typeof obj[key] !== "string" || (obj[key] as string).trim().length === 0) {
        diagnostics.push({
          severity: "error",
          code: "malformed_binding_object",
          path: `${path}/${key}`,
          message: `"${key}" must be a non-empty string.`,
        });
      }
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      validateBindingTree(v, `${path}/${k}`, diagnostics);
    }
    return;
  }
  diagnostics.push({
    severity: "error",
    code: "invalid_binding_value",
    path,
    message: `Unsupported non-JSON value (${typeof val}) in binding expression.`,
  });
}

/**
 * Static plain-English capability and side-effect audit for human visual review.
 * When resolved submachines are provided, inspects their actual action/wait/checkpoint states
 * transitively rather than guessing capabilities from submachine names.
 */
export function buildCapabilityAudit(
  def: StateMachineDefinition,
  resolvedSubmachines?: Readonly<Record<string, PinnedSubmachineEntry>>,
  actionIdentities?: Readonly<Record<string, import("./types.js").PinnedActionIdentity>>,
): CapabilityAudit {
  const actionsUsed = new Set<string>();
  const submachinesImported = new Set<string>();
  const terminalStates: { id: string; status: TerminalStatus }[] = [];
  let wakesOwningSession = false;
  let hasSchedulingOrWaits = false;
  let hasCheckpoints = false;
  let hasSessionTasks = false;
  let hasAgentPools = false;
  let maxLoopVisits: number | null = def.limits?.maxTotalVisits ?? null;

  const inspectMachine = (machine: StateMachineDefinition, isRoot: boolean) => {
    for (const [id, st] of Object.entries(machine.states)) {
      if (isRoot && st.maxVisits !== undefined) {
        maxLoopVisits = maxLoopVisits === null ? st.maxVisits : Math.max(maxLoopVisits, st.maxVisits);
      }
      switch (st.type) {
        case "action":
          actionsUsed.add(st.action);
          if (st.action === "session.wake") wakesOwningSession = true;
          break;
        case "wait":
          hasSchedulingOrWaits = true;
          break;
        case "checkpoint":
          hasCheckpoints = true;
          break;
        case "session_task":
          hasSessionTasks = true;
          wakesOwningSession = true;
          break;
        case "agent_pool":
          hasAgentPools = true;
          break;
        case "submachine": {
          const ref = machine.imports?.[st.machine] ?? st.machine;
          submachinesImported.add(ref);
          break;
        }
        case "terminal":
          if (isRoot) {
            terminalStates.push({ id, status: st.status });
          }
          break;
        case "decision":
          break;
        default: {
          const _exhaustive: never = st;
          void _exhaustive;
        }
      }
    }
  };

  inspectMachine(def, true);
  if (resolvedSubmachines) {
    for (const entry of Object.values(resolvedSubmachines)) {
      inspectMachine(entry.definition, false);
    }
  }

  const requiredInputs = Array.isArray(def.inputs.schema.required)
    ? def.inputs.schema.required.filter((x): x is string => typeof x === "string")
    : [];

  const highlights: string[] = [];
  const executableActions = Object.fromEntries([...actionsUsed]
    .filter((name) => !DEFAULT_KNOWN_ACTIONS.has(name))
    .flatMap((name) => actionIdentities?.[name] ? [[name, actionIdentities[name]]] : []));
  const customNames = [...actionsUsed].filter((name) => !DEFAULT_KNOWN_ACTIONS.has(name));
  if (actionsUsed.size > 0) {
    highlights.push(`Actions: ${[...actionsUsed].join(", ")}`);
  } else {
    highlights.push("No direct built-in actions in root graph");
  }
  if (hasSessionTasks) {
    highlights.push("Steers the owning Copilot session through interactive session_task stages (loadmaster_complete_stage)");
  }
  if (hasAgentPools) {
    highlights.push("Spawns parallel cross-model subagent review pools via ctx.parallel + ctx.agent (non-Anthropic models only)");
  }
  if (wakesOwningSession) {
    highlights.push("Wakes the owning Copilot session via session.send (preserves active model & context)");
  }
  if (hasSchedulingOrWaits) {
    highlights.push("Uses scheduled waits/polling with cooperative cancellation (zero LLM turns while waiting)");
  }
  if (hasCheckpoints) {
    highlights.push("Includes durable human/session approval checkpoints (ctx.pause)");
  }
  if (submachinesImported.size > 0) {
    highlights.push(`Composes reusable sub-machines: ${[...submachinesImported].join(", ")}`);
  }
  if (customNames.length) {
    highlights.push(`EXECUTABLE third-party actions (full local privileges, no sandbox): ${customNames.join(", ")}`);
    for (const [name, identity] of Object.entries(executableActions)) {
      highlights.push(`${name}: ${identity.pluginId}@${identity.version}, SHA-256 ${identity.digest}, trust ${identity.trustMode}`);
    }
  }
  highlights.push("YAML contains no executable code; built-in GitHub polling actions are read-only");

  return {
    workflowName: def.metadata.name,
    version: def.metadata.version,
    summary: def.metadata.description,
    actionsUsed: [...actionsUsed],
    wakesOwningSession,
    hasSchedulingOrWaits,
    hasCheckpoints,
    hasSessionTasks,
    hasAgentPools,
    submachinesImported: [...submachinesImported],
    maxLoopVisits,
    terminalStates,
    requiredInputs,
    highlights,
    ...(customNames.length ? { executableActions } : {}),
  };
}

/**
 * Compute a semantic node-level diff between a prior revision and a proposed draft
 * for React Flow `[+NEW]` / `[~MOD]` review badges.
 */
export function computeSemanticDiff(
  base: StateMachineDefinition | null,
  baseRevision: string | null,
  target: StateMachineDefinition,
): SemanticDiff {
  const statesDiff: Record<string, StateDiffEntry> = {};
  const summaryLines: string[] = [];

  if (!base) {
    for (const stateId of Object.keys(target.states)) {
      statesDiff[stateId] = { stateId, badge: "added", details: ["New state in initial revision"] };
    }
    summaryLines.push(`New workflow "${target.metadata.name}" v${target.metadata.version} with ${Object.keys(target.states).length} states.`);
    return {
      baseRevision: null,
      baseVersion: null,
      targetVersion: target.metadata.version,
      metadataChanged: true,
      inputsSchemaChanged: true,
      states: statesDiff,
      summaryLines,
    };
  }

  const metadataChanged = JSON.stringify(base.metadata) !== JSON.stringify(target.metadata);
  const inputsSchemaChanged = JSON.stringify(base.inputs.schema) !== JSON.stringify(target.inputs.schema);
  if (metadataChanged) summaryLines.push(`Metadata updated (v${base.metadata.version} -> v${target.metadata.version}).`);
  if (inputsSchemaChanged) summaryLines.push("Input JSON Schema modified.");

  const allIds = new Set([...Object.keys(base.states), ...Object.keys(target.states)]);
  for (const stateId of allIds) {
    const prev = base.states[stateId];
    const next = target.states[stateId];
    let badge: DiffBadge;
    const details: string[] = [];

    if (!prev && next) {
      badge = "added";
      details.push(`Added ${next.type} state`);
      summaryLines.push(`[+NEW] State "${stateId}" (${next.type})`);
    } else if (prev && !next) {
      badge = "removed";
      details.push(`Removed ${prev.type} state`);
      summaryLines.push(`[-DEL] State "${stateId}" (${prev.type})`);
    } else if (prev && next) {
      if (JSON.stringify(prev) === JSON.stringify(next)) {
        badge = "unchanged";
      } else {
        badge = "modified";
        if (prev.type !== next.type) details.push(`Type changed: ${prev.type} -> ${next.type}`);
        if (prev.description !== next.description) details.push("Description updated");
        if (prev.maxVisits !== next.maxVisits) details.push(`maxVisits: ${prev.maxVisits ?? "none"} -> ${next.maxVisits ?? "none"}`);
        if (prev.type !== "terminal" && next.type !== "terminal") {
          if (JSON.stringify(prev.transitions) !== JSON.stringify(next.transitions)) {
            details.push("Transitions modified");
          }
        }
        if (details.length === 0) details.push("State configuration updated");
        summaryLines.push(`[~MOD] State "${stateId}": ${details.join("; ")}`);
      }
    } else {
      badge = "unchanged";
    }

    statesDiff[stateId] = { stateId, badge, details };
  }

  if (summaryLines.length === 0) {
    summaryLines.push("No semantic changes from prior revision.");
  }

  return {
    baseRevision,
    baseVersion: base.metadata.version,
    targetVersion: target.metadata.version,
    metadataChanged,
    inputsSchemaChanged,
    states: statesDiff,
    summaryLines,
  };
}
