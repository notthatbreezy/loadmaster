import React, { useEffect, useState } from "react";
import type { JsonObject, JsonValue } from "../../definition/types.js";

interface JsonSchemaProperty {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: JsonValue;
  enum?: JsonValue[];
  minimum?: number;
  maximum?: number;
  format?: string;
  "x-hidden"?: boolean;
}

export interface SchemaFieldNote {
  readonly text: string;
  readonly tone?: "muted" | "warn";
}

const UPPERCASE_WORDS = new Set(["pr", "url", "uri", "sha", "id", "api", "yaml", "json", "ghe", "cli"]);

export function humanizeIdentifier(key: string): string {
  const spaced = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim();
  if (!spaced) return key;
  return spaced
    .split(/\s+/)
    .map((word) => {
      const lower = word.toLowerCase();
      if (UPPERCASE_WORDS.has(lower)) return lower.toUpperCase();
      return lower.charAt(0).toUpperCase() + lower.slice(1);
    })
    .join(" ");
}

export function validateNumericFieldValue(
  prop: JsonSchemaProperty,
  val: JsonValue | undefined,
): string | null {
  if (val === undefined || val === null) return null;
  const typeStr = Array.isArray(prop.type) ? prop.type[0] : prop.type;
  if (typeStr !== "integer" && typeStr !== "number") return null;
  if (typeof val !== "number" || !Number.isFinite(val)) {
    return "Enter a valid number.";
  }
  if (typeStr === "integer" && !Number.isInteger(val)) {
    return "Must be a whole number.";
  }
  if (prop.minimum !== undefined && val < prop.minimum) {
    return `Must be at least ${prop.minimum}.`;
  }
  if (prop.maximum !== undefined && val > prop.maximum) {
    return `Must be at most ${prop.maximum}.`;
  }
  return null;
}

export function getSchemaNumericErrors(
  schema: JsonObject,
  values: JsonObject,
): Record<string, string> {
  const props = (schema.properties ?? {}) as Record<string, JsonSchemaProperty>;
  const errors: Record<string, string> = {};
  for (const [key, prop] of Object.entries(props)) {
    const err = validateNumericFieldValue(prop, values[key]);
    if (err) errors[key] = err;
  }
  return errors;
}

export function hasMissingRequiredValues(schema: JsonObject, values: JsonObject): boolean {
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];
  const props = (schema.properties ?? {}) as Record<string, JsonSchemaProperty>;
  for (const key of required) {
    const val = values[key];
    const prop = props[key];
    const typeStr = Array.isArray(prop?.type) ? prop?.type[0] : prop?.type;
    if (val === undefined || val === null) return true;
    if (typeStr === "string" || (!typeStr && typeof val === "string")) {
      if (typeof val !== "string" || val.trim().length === 0) return true;
    }
    if (typeStr === "integer" || typeStr === "number") {
      if (typeof val !== "number" || !Number.isFinite(val)) return true;
    }
  }
  return false;
}

function deepEqual(a: JsonValue, b: JsonValue): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== typeof b) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    return a.every((item, idx) => deepEqual(item, b[idx]!));
  }
  if (Array.isArray(a) || Array.isArray(b)) return false;
  if (typeof a === "object" && typeof b === "object") {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every(
      (k) =>
        Object.prototype.hasOwnProperty.call(b, k) &&
        deepEqual((a as JsonObject)[k]!, (b as JsonObject)[k]!),
    );
  }
  return false;
}

export function buildInitialFormValues(
  schema: JsonObject,
  prefill?: JsonObject,
): JsonObject {
  const props = (schema.properties ?? {}) as Record<string, JsonSchemaProperty>;
  const required = new Set<string>(
    Array.isArray(schema.required) ? (schema.required as string[]) : [],
  );
  const out: JsonObject = {};
  for (const [key, prop] of Object.entries(props)) {
    if (prefill && prefill[key] !== undefined) {
      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        const prefillVal = prefill[key]!;
        out[key] = prop.enum.some((opt) => deepEqual(opt, prefillVal))
          ? prefillVal
          : prop.default !== undefined
            ? prop.default
            : prop.enum[0]!;
      } else {
        out[key] = prefill[key]!;
      }
    } else if (prop.default !== undefined) {
      out[key] = prop.default;
    } else if (required.has(key)) {
      if (Array.isArray(prop.enum) && prop.enum.length > 0) {
        out[key] = prop.enum[0]!;
      } else {
        const t = Array.isArray(prop.type) ? prop.type[0] : prop.type;
        if (t === "boolean") out[key] = false;
        else if (t === "integer" || t === "number") out[key] = prop.minimum ?? 0;
        else if (t === "object") out[key] = {};
        else if (t === "array") out[key] = [];
        else out[key] = "";
      }
    }
    // Optional fields without a prefill or explicit schema default are intentionally omitted
    // so downstream validators can apply defaults/inference while still rejecting explicit invalid values.
  }
  if (prefill && schema.additionalProperties !== false) {
    for (const [key, value] of Object.entries(prefill)) {
      if (!(key in props) && value !== undefined) {
        out[key] = value;
      }
    }
  }
  return out;
}

export function SchemaForm(props: {
  schema: JsonObject;
  values: JsonObject;
  onChange: (next: JsonObject) => void;
  onValidityChange?: (valid: boolean) => void;
  fieldNotes?: Record<string, SchemaFieldNote | undefined>;
}) {
  const [jsonDrafts, setJsonDrafts] = useState<Record<string, string>>({});
  const [jsonErrors, setJsonErrors] = useState<Record<string, string | null>>({});
  const [numberDrafts, setNumberDrafts] = useState<Record<string, string>>({});
  const [numberErrors, setNumberErrors] = useState<Record<string, string>>({});

  // Reset local draft buffers when schema identity changes
  useEffect(() => {
    setJsonDrafts({});
    setJsonErrors({});
    setNumberDrafts({});
    setNumberErrors({});
  }, [props.schema]);

  const valueNumericErrors = getSchemaNumericErrors(props.schema, props.values);

  useEffect(() => {
    const jsonOk = Object.values(jsonErrors).every((e) => !e);
    const numOk =
      Object.keys(numberErrors).length === 0 && Object.keys(valueNumericErrors).length === 0;
    const reqOk = !hasMissingRequiredValues(props.schema, props.values);
    props.onValidityChange?.(jsonOk && numOk && reqOk);
  }, [jsonErrors, numberErrors, valueNumericErrors, props.schema, props.values, props.onValidityChange]);

  const properties = (props.schema.properties ?? {}) as Record<string, JsonSchemaProperty>;
  const required = new Set<string>(
    Array.isArray(props.schema.required) ? (props.schema.required as string[]) : [],
  );

  const entries = Object.entries(properties).filter(([, prop]) => prop["x-hidden"] !== true);
  if (entries.length === 0) {
    return <div className="lm-muted">This workflow takes no input parameters.</div>;
  }

  const updateField = (key: string, value: JsonValue) => {
    props.onChange({ ...props.values, [key]: value });
  };

  const unsetField = (key: string) => {
    const nextValues = { ...props.values };
    delete nextValues[key];
    props.onChange(nextValues);
  };

  return (
    <div className="lm-stack">
      {entries.map(([key, prop]) => {
        const typeStr = Array.isArray(prop.type) ? prop.type[0] : prop.type;
        const val = props.values[key];
        const isReq = required.has(key);
        const label = prop.title?.trim() || humanizeIdentifier(key);
        const fieldNote = props.fieldNotes?.[key];

        return (
          <div key={key} className="lm-stack" style={{ gap: 3 }}>
            <label style={{ fontSize: 12, fontWeight: 600 }}>
              {label}
              {isReq && <span style={{ color: "var(--lm-danger)", marginLeft: 3 }}>*</span>}
            </label>
            {prop.description && (
              <div className="lm-muted" style={{ fontSize: 11.5 }}>
                {prop.description}
              </div>
            )}

            {Array.isArray(prop.enum) && prop.enum.length > 0 ? (
              (() => {
                const allowUnset = !isReq && prop.default === undefined;
                const matchedIdx = prop.enum.findIndex(
                  (opt) => val !== undefined && deepEqual(opt, val),
                );
                const selectValue =
                  matchedIdx >= 0 ? String(matchedIdx) : allowUnset ? "" : "0";
                return (
                  <select
                    className="lm-select"
                    value={selectValue}
                    onChange={(e) => {
                      if (e.target.value === "" && allowUnset) {
                        unsetField(key);
                        return;
                      }
                      const idx = Number.parseInt(e.target.value, 10);
                      const chosen = prop.enum?.[idx];
                      if (chosen !== undefined) {
                        updateField(key, chosen);
                      }
                    }}
                  >
                    {allowUnset && <option value="">Auto (unset)</option>}
                    {prop.enum.map((opt, idx) => (
                      <option key={idx} value={String(idx)}>
                        {typeof opt === "string" ? opt : JSON.stringify(opt)}
                      </option>
                    ))}
                  </select>
                );
              })()
            ) : typeStr === "boolean" ? (
              <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={Boolean(val)}
                  onChange={(e) => updateField(key, e.target.checked)}
                />
                <span style={{ fontSize: 12 }}>{Boolean(val) ? "Enabled" : "Disabled"}</span>
              </label>
            ) : typeStr === "integer" || typeStr === "number" ? (
              <div className="lm-stack" style={{ gap: 2 }}>
                <input
                  className="lm-input"
                  type="number"
                  step={typeStr === "number" ? "any" : 1}
                  min={prop.minimum}
                  max={prop.maximum}
                  value={
                    numberDrafts[key] !== undefined
                      ? numberDrafts[key]
                      : val === undefined || val === null
                        ? ""
                        : String(val)
                  }
                  onChange={(e) => {
                    const raw = e.currentTarget.value;
                    const badInput = Boolean(e.currentTarget.validity?.badInput);
                    setNumberDrafts((prev) => ({ ...prev, [key]: raw }));

                    if (badInput) {
                      setNumberErrors((prev) => ({ ...prev, [key]: "Enter a valid number." }));
                      return;
                    }

                    if (raw.trim() === "") {
                      setNumberErrors((prev) => {
                        const next = { ...prev };
                        if (isReq) {
                          next[key] = "Required number.";
                        } else {
                          delete next[key];
                        }
                        return next;
                      });
                      const nextValues = { ...props.values };
                      delete nextValues[key];
                      props.onChange(nextValues);
                      return;
                    }

                    const num = Number(raw);
                    const err = validateNumericFieldValue(prop, num);
                    if (err) {
                      setNumberErrors((prev) => ({ ...prev, [key]: err }));
                      return;
                    }
                    setNumberErrors((prev) => {
                      const next = { ...prev };
                      delete next[key];
                      return next;
                    });
                    updateField(key, num);
                  }}
                />
                {(numberErrors[key] ?? valueNumericErrors[key]) && (
                  <div style={{ color: "var(--lm-danger)", fontSize: 11 }}>
                    {numberErrors[key] ?? valueNumericErrors[key]}
                  </div>
                )}
              </div>
            ) : typeStr === "object" || typeStr === "array" ? (
              <div className="lm-stack" style={{ gap: 2 }}>
                <textarea
                  className="lm-input"
                  rows={val === undefined && jsonDrafts[key] === undefined ? 2 : 3}
                  style={{ fontFamily: "monospace", fontSize: 11.5 }}
                  placeholder={
                    !isReq && prop.default === undefined
                      ? `Optional JSON ${typeStr} — leave blank to use workflow default`
                      : ""
                  }
                  value={
                    jsonDrafts[key] !== undefined
                      ? jsonDrafts[key]
                      : val === undefined
                        ? ""
                        : JSON.stringify(val, null, 2)
                  }
                  onChange={(e) => {
                    const text = e.target.value;
                    setJsonDrafts((prev) => ({ ...prev, [key]: text }));
                    if (text.trim() === "" && !isReq && prop.default === undefined) {
                      setJsonErrors((prev) => ({ ...prev, [key]: null }));
                      unsetField(key);
                      return;
                    }
                    try {
                      const parsed = JSON.parse(text) as JsonValue;
                      const validType =
                        typeStr === "array"
                          ? Array.isArray(parsed)
                          : parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
                      if (!validType) {
                        setJsonErrors((prev) => ({
                          ...prev,
                          [key]: `Expected a JSON ${typeStr}.`,
                        }));
                        return;
                      }
                      setJsonErrors((prev) => ({ ...prev, [key]: null }));
                      updateField(key, parsed);
                    } catch {
                      setJsonErrors((prev) => ({ ...prev, [key]: "Invalid JSON syntax." }));
                    }
                  }}
                />
                {jsonErrors[key] && (
                  <div style={{ color: "var(--lm-danger)", fontSize: 11 }}>{jsonErrors[key]}</div>
                )}
              </div>
            ) : (
              <input
                className="lm-input"
                type="text"
                data-field-key={key}
                placeholder={prop.format === "uri" ? "https://github.com/owner/repo/pull/123" : ""}
                value={typeof val === "string" ? val : val == null ? "" : JSON.stringify(val)}
                onChange={(e) => {
                  const next = e.target.value;
                  if (next === "" && !isReq && prop.default === undefined) {
                    unsetField(key);
                  } else {
                    updateField(key, next);
                  }
                }}
              />
            )}
            {fieldNote && (
              <div
                className={fieldNote.tone === "warn" ? undefined : "lm-muted"}
                style={{
                  fontSize: 11,
                  color: fieldNote.tone === "warn" ? "var(--lm-warn)" : undefined,
                }}
              >
                {fieldNote.text}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
