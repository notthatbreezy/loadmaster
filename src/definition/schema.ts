import Ajv, { type ErrorObject, type ValidateFunction } from "ajv";
import addFormats from "ajv-formats";
import type { JsonObject, JsonSchemaObject, JsonValue, ValidationDiagnostic } from "./types.js";

function createAjvInstance(): Ajv {
  const ajv = new Ajv({
    allErrors: true,
    strict: false,
    useDefaults: true,
    coerceTypes: false,
    allowUnionTypes: true,
  });
  addFormats(ajv);
  return ajv;
}

const ajvInstance = createAjvInstance();

/**
 * Resolve local `#/schemas/...` JSON Pointers inside a schema object.
 * Rejects remote/external `$ref` URIs so network schema loading is impossible.
 */
export function resolveLocalSchemaRefs(
  schema: JsonSchemaObject,
  namedSchemas: Readonly<Record<string, JsonSchemaObject>> = {},
  seenRefs: ReadonlySet<string> = new Set(),
): { ok: true; schema: JsonSchemaObject } | { ok: false; error: string } {
  if (typeof schema.$ref === "string") {
    const ref = schema.$ref;
    if (!ref.startsWith("#/schemas/")) {
      return {
        ok: false,
        error: `Unsupported $ref "${ref}". Only local "#/schemas/<Name>" references are allowed.`,
      };
    }
    if (seenRefs.has(ref)) {
      return { ok: false, error: `Cyclic schema $ref detected at "${ref}".` };
    }
    const name = ref.slice("#/schemas/".length);
    const target = namedSchemas[name];
    if (!target) {
      return { ok: false, error: `Unknown local schema reference "${ref}".` };
    }
    const nextSeen = new Set(seenRefs);
    nextSeen.add(ref);
    return resolveLocalSchemaRefs(target, namedSchemas, nextSeen);
  }

  const out: Record<string, JsonValue> = {};
  for (const [key, val] of Object.entries(schema)) {
    if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
      const nextProps: Record<string, JsonValue> = {};
      for (const [propKey, propSchema] of Object.entries(val)) {
        if (propSchema && typeof propSchema === "object" && !Array.isArray(propSchema)) {
          const resolved = resolveLocalSchemaRefs(propSchema as JsonSchemaObject, namedSchemas, seenRefs);
          if (!resolved.ok) return resolved;
          nextProps[propKey] = resolved.schema;
        } else {
          nextProps[propKey] = propSchema;
        }
      }
      out[key] = nextProps;
    } else if (key === "items" && val && typeof val === "object" && !Array.isArray(val)) {
      const resolved = resolveLocalSchemaRefs(val as JsonSchemaObject, namedSchemas, seenRefs);
      if (!resolved.ok) return resolved;
      out[key] = resolved.schema;
    } else if ((key === "anyOf" || key === "oneOf" || key === "allOf") && Array.isArray(val)) {
      const branches: JsonValue[] = [];
      for (const branch of val) {
        if (branch && typeof branch === "object" && !Array.isArray(branch)) {
          const resolved = resolveLocalSchemaRefs(branch as JsonSchemaObject, namedSchemas, seenRefs);
          if (!resolved.ok) return resolved;
          branches.push(resolved.schema);
        } else {
          branches.push(branch);
        }
      }
      out[key] = branches;
    } else {
      out[key] = val;
    }
  }
  return { ok: true, schema: out };
}

export function compileJsonSchema(
  schema: JsonSchemaObject,
  namedSchemas: Readonly<Record<string, JsonSchemaObject>> = {},
): { ok: true; validate: ValidateFunction; resolvedSchema: JsonSchemaObject } | { ok: false; error: string } {
  const resolved = resolveLocalSchemaRefs(schema, namedSchemas);
  if (!resolved.ok) return resolved;
  try {
    const validate = ajvInstance.compile(resolved.schema);
    return { ok: true, validate, resolvedSchema: resolved.schema };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function validateAgainstSchema(
  schema: JsonSchemaObject,
  data: unknown,
  basePath: string,
  namedSchemas: Readonly<Record<string, JsonSchemaObject>> = {},
): { ok: true; value: JsonValue } | { ok: false; diagnostics: ValidationDiagnostic[] } {
  const compiled = compileJsonSchema(schema, namedSchemas);
  if (!compiled.ok) {
    return {
      ok: false,
      diagnostics: [
        {
          severity: "error",
          code: "schema_invalid",
          path: basePath,
          message: compiled.error,
        },
      ],
    };
  }

  // Deep-clone so Ajv's `useDefaults: true` never mutates caller-owned objects.
  const cloned = data === undefined ? undefined : (JSON.parse(JSON.stringify(data)) as JsonValue);
  const valid = compiled.validate(cloned);
  if (valid) {
    return { ok: true, value: cloned as JsonValue };
  }

  const errors: ErrorObject[] = compiled.validate.errors ?? [];
  return {
    ok: false,
    diagnostics: errors.map((err) => ({
      severity: "error",
      code: `schema_${err.keyword}`,
      path: `${basePath}${err.instancePath || ""}`,
      message: `${err.instancePath || "/"} ${err.message ?? "failed schema validation"}`.trim(),
    })),
  };
}

export const FORBIDDEN_PROTO_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function hasForbiddenProtoKey(obj: Record<string, unknown>): boolean {
  for (const key of Object.keys(obj)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) {
      return true;
    }
  }
  return false;
}

export function isJsonObject(value: unknown): value is JsonObject {
  return isPlainObject(value);
}
