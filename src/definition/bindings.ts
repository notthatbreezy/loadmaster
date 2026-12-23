import type {
  BindingValue,
  DecisionCase,
  DecisionCondition,
  JsonObject,
  JsonValue,
  PointerBind,
  TemplateBind,
} from "./types.js";

export interface BindingScope {
  readonly inputs: JsonObject;
  readonly input: JsonValue;
  readonly states: Readonly<Record<string, { readonly output?: JsonValue; readonly outcome?: string }>>;
  readonly runtime?: JsonObject;
}

export function isPointerBind(value: unknown): value is PointerBind {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "$bind" in value &&
    typeof (value as { $bind: unknown }).$bind === "string" &&
    Object.keys(value).length === 1
  );
}

export function isTemplateBind(value: unknown): value is TemplateBind {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    "$template" in value &&
    typeof (value as { $template: unknown }).$template === "string" &&
    Object.keys(value).length === 1
  );
}

/**
 * Resolve a RFC 6901 JSON Pointer (`/inputs/prUrl`) or dot-path (`inputs.prUrl`)
 * against the workflow's binding scope. Zero JavaScript evaluation.
 */
export function resolvePath(scope: BindingScope, rawPath: string): JsonValue | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;

  let segments: string[];
  if (trimmed.startsWith("/")) {
    segments = trimmed
      .slice(1)
      .split("/")
      .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  } else {
    segments = trimmed.split(".");
  }

  let current: unknown = scope;
  for (const seg of segments) {
    if (current === null || current === undefined || typeof current !== "object") {
      return undefined;
    }
    if (Array.isArray(current)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
    } else {
      const record = current as Record<string, unknown>;
      if (!Object.prototype.hasOwnProperty.call(record, seg)) return undefined;
      current = record[seg];
    }
  }
  return current as JsonValue | undefined;
}

const WHOLE_SHORTHAND_RE = /^\$\{\s*([A-Za-z0-9_./-]+)\s*\}$/;

/**
 * Evaluate a declarative binding expression.
 * Supports `{ $bind: "/inputs/foo" }`, `{ $template: "Hello {{input.name}}" }`,
 * whole-value shorthand `"${inputs.foo}"`, and nested objects/arrays.
 */
export function evaluateBinding(expr: BindingValue, scope: BindingScope): JsonValue {
  if (expr === null || typeof expr === "boolean" || typeof expr === "number") {
    return expr;
  }

  if (typeof expr === "string") {
    const match = WHOLE_SHORTHAND_RE.exec(expr);
    if (match && match[1]) {
      const resolved = resolvePath(scope, match[1]);
      return resolved === undefined ? null : resolved;
    }
    return expr;
  }

  if (Array.isArray(expr)) {
    return expr.map((item) => evaluateBinding(item, scope));
  }

  if (isPointerBind(expr)) {
    const resolved = resolvePath(scope, expr.$bind);
    return resolved === undefined ? null : resolved;
  }

  if (isTemplateBind(expr)) {
    return renderMustacheTemplate(expr.$template, scope);
  }

  const out: JsonObject = {};
  for (const [k, v] of Object.entries(expr as Readonly<Record<string, BindingValue>>)) {
    out[k] = evaluateBinding(v, scope);
  }
  return out;
}

const MUSTACHE_RE = /\{\{\s*([A-Za-z0-9_./-]+)\s*\}\}/g;

/**
 * Safe Mustache-style string interpolation (`{{prUrl}}` or `{{input.headSha}}`).
 * Looks up keys in a flat map or BindingScope without executing code.
 */
export function renderMustacheTemplate(
  template: string,
  values: Readonly<Record<string, JsonValue>> | BindingScope,
): string {
  return template.replace(MUSTACHE_RE, (_full, rawKey: string) => {
    const key = rawKey.trim();
    let val: JsonValue | undefined;

    if (
      typeof values === "object" &&
      values !== null &&
      Object.prototype.hasOwnProperty.call(values, key)
    ) {
      val = (values as Record<string, JsonValue>)[key];
    } else {
      val = resolvePath(values as BindingScope, key);
    }

    if (val === undefined || val === null) return "";
    if (typeof val === "string") return val;
    if (typeof val === "number" || typeof val === "boolean") return String(val);
    return JSON.stringify(val);
  });
}

export function evaluateCondition(cond: DecisionCondition, scope: BindingScope): boolean {
  const actual = resolvePath(scope, cond.path);
  switch (cond.op) {
    case "exists":
      return actual !== undefined && actual !== null;
    case "truthy":
      return Boolean(actual);
    case "falsy":
      return !actual;
    case "eq":
      return deepEqualJson(actual, cond.value);
    case "neq":
      return !deepEqualJson(actual, cond.value);
    case "gt":
      return typeof actual === "number" && typeof cond.value === "number" && actual > cond.value;
    case "gte":
      return typeof actual === "number" && typeof cond.value === "number" && actual >= cond.value;
    case "lt":
      return typeof actual === "number" && typeof cond.value === "number" && actual < cond.value;
    case "lte":
      return typeof actual === "number" && typeof cond.value === "number" && actual <= cond.value;
    case "in":
      return (
        Array.isArray(cond.value) &&
        cond.value.some((candidate) => deepEqualJson(actual, candidate))
      );
    default: {
      const _exhaustive: never = cond.op;
      return _exhaustive;
    }
  }
}

export function evaluateDecisionCases(
  cases: readonly DecisionCase[],
  defaultOutcome: string,
  scope: BindingScope,
): string {
  for (const c of cases) {
    const list = Array.isArray(c.when) ? c.when : [c.when];
    if (list.every((cond) => evaluateCondition(cond, scope))) {
      return c.outcome;
    }
  }
  return defaultOutcome;
}

function deepEqualJson(a: JsonValue | undefined, b: JsonValue | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined || a === null || b === null) return false;
  if (typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqualJson(item, b[idx]));
  }
  if (typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((k) => deepEqualJson(a[k], b[k]));
  }
  return false;
}
