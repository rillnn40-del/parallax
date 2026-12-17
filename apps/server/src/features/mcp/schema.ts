import { compile, type FormatCheck } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { MCP_LIMITS, type McpUnsupportedReason } from "@parallax/shared";
import { RE2JS } from "re2js";
import {
  RESERVED_OBJECT_KEYS,
  inspectSchemaSafety,
  unsafeValue,
  type PrivateText,
} from "./privacy.ts";

const VALID_TYPES = new Set([
  "object",
  "array",
  "string",
  "integer",
  "number",
  "boolean",
  "null",
]);
const PROPERTY_NAME_RE = /^[a-zA-Z_$@][a-zA-Z0-9_.$:@/-]{0,127}$/;
const MAX_CONTAINER_DEPTH = 10;
const MAX_RECURSION_NESTING = 24;
const MAX_EXPANDED_NODES = 512;
const MAX_PROPERTIES = 128;
const MAX_ALTERNATIVES = 32;
const MAX_ENUM_ITEMS = 256;
const MAX_PROJECTED_BYTES = MCP_LIMITS.definitionBytes * 2;

export function clip(text: string, limit: number) {
  return Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").trim())
    .slice(0, limit)
    .join("");
}

type Schema = Record<string, unknown>;
type Subschema = Schema | boolean;

export type ProjectSchemaResult =
  | { readonly ok: true; readonly parameters: Schema }
  | { readonly ok: false; readonly reason: McpUnsupportedReason };

class SchemaRejectError extends Error {
  readonly reason: McpUnsupportedReason;
  constructor(reason: McpUnsupportedReason) {
    super(reason);
    this.reason = reason;
  }
}

function isPlainObject(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseTypes(raw: unknown): string | string[] | undefined {
  if (typeof raw === "string") {
    return VALID_TYPES.has(raw) ? raw : undefined;
  }
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item === "string" && VALID_TYPES.has(item) && !out.includes(item)) {
        out.push(item);
      }
    }
    if (out.length === 1) return out[0];
    if (out.length > 1) return out;
  }
  return undefined;
}

function resolveLocalPointer(root: Schema, ref: string): unknown {
  if (ref === "#") {
    throw new SchemaRejectError("cyclic_ref");
  }
  if (!ref.startsWith("#/")) {
    throw new SchemaRejectError(ref.startsWith("#") ? "unsafe_schema" : "external_ref");
  }
  const segments = ref
    .slice(2)
    .split("/")
    .map((seg) => seg.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = root;
  for (const seg of segments) {
    if (RESERVED_OBJECT_KEYS.has(seg)) {
      throw new SchemaRejectError("unsafe_schema");
    }
    if (Array.isArray(current)) {
      const idx = Number(seg);
      if (!Number.isInteger(idx) || idx < 0 || idx >= current.length) {
        throw new SchemaRejectError("unsafe_schema");
      }
      current = current[idx];
    } else if (isPlainObject(current) && Object.hasOwn(current, seg)) {
      current = current[seg];
    } else {
      throw new SchemaRejectError("unsafe_schema");
    }
  }
  return current;
}

function checkDefaultAgainst(
  schema: Schema,
  defaultValue: unknown,
  checks: Record<string, FormatCheck>,
): boolean {
  try {
    return compile(schema, { formats: checks }).check(defaultValue);
  } catch {
    return false;
  }
}

// Only normalized schema nodes are copied. Never pass remote pattern strings to
// Pi's JS RegExp compiler. The execution validator uses private RE2 format hooks.
export function projectSchema(
  input: unknown,
  blocked: PrivateText,
): ProjectSchemaResult {
  const safetyIssue = inspectSchemaSafety(input);
  if (safetyIssue !== null) {
    return { ok: false, reason: safetyIssue };
  }
  if (!isPlainObject(input)) {
    return { ok: false, reason: "unsafe_schema" };
  }

  const root = input;
  const checks: Record<string, FormatCheck> = { ...formats };
  let serial = 0;
  let expandedNodes = 0;

  function visitSubschema(
    value: unknown,
    depth: number,
    nesting: number,
    activeRefs: Set<string>,
  ): { readonly pub: Subschema; readonly val: Subschema } {
    if (typeof value === "boolean") {
      return { pub: value, val: value };
    }
    return visitObject(value, depth, nesting, activeRefs);
  }

  function visitObject(
    value: unknown,
    depth: number,
    nesting: number,
    activeRefs: Set<string>,
  ): { readonly pub: Schema; readonly val: Schema } {
    if (++expandedNodes > MAX_EXPANDED_NODES) {
      throw new SchemaRejectError("definition_too_large");
    }
    if (nesting > MAX_RECURSION_NESTING) {
      throw new SchemaRejectError("unsafe_schema");
    }
    if (!isPlainObject(value)) {
      throw new SchemaRejectError("unsafe_schema");
    }

    // Inline local JSON Pointer `#/...` references with cycle stack detection.
    if (Object.hasOwn(value, "$ref")) {
      const ref = value.$ref;
      if (typeof ref !== "string" || !ref.startsWith("#")) {
        throw new SchemaRejectError("external_ref");
      }
      if (ref === "#" || activeRefs.has(ref)) {
        throw new SchemaRejectError("cyclic_ref");
      }
      const target = resolveLocalPointer(root, ref);
      if (typeof target === "boolean") {
        if (nesting === 0) {
          throw new SchemaRejectError("unsafe_schema");
        }
        const empty: Schema = target ? {} : { not: {} };
        return { pub: empty, val: empty };
      }
      if (!isPlainObject(target)) {
        throw new SchemaRejectError("unsafe_schema");
      }
      const merged: Schema = { ...target };
      for (const [k, v] of Object.entries(value)) {
        if (k !== "$ref") {
          merged[k] = v;
        }
      }
      activeRefs.add(ref);
      try {
        return visitObject(merged, depth, nesting, activeRefs);
      } finally {
        activeRefs.delete(ref);
      }
    }

    const parsedType = parseTypes(value.type);
    const isRoot = nesting === 0;
    const effectiveType = isRoot && parsedType === undefined ? "object" : parsedType;
    if (isRoot) {
      if (effectiveType !== "object" || value.nullable === true) {
        throw new SchemaRejectError("unsafe_schema");
      }
    }

    const kinds =
      effectiveType === undefined
        ? []
        : Array.isArray(effectiveType)
          ? effectiveType
          : [effectiveType];
    const hasProperties = isPlainObject(value.properties);
    const hasItems = value.items !== undefined;
    const hasPrefixItems = Array.isArray(value.prefixItems);
    const isContainer =
      kinds.includes("object") ||
      kinds.includes("array") ||
      hasProperties ||
      hasItems ||
      hasPrefixItems;
    const nextDepth = isContainer ? depth + 1 : depth;
    if (nextDepth > MAX_CONTAINER_DEPTH) {
      throw new SchemaRejectError("unsafe_schema");
    }

    const pub: Schema = {};
    const val: Schema = {};
    const setBoth = (k: string, v: unknown) => {
      pub[k] = v;
      val[k] = v;
    };

    if (effectiveType !== undefined) {
      setBoth("type", effectiveType);
    }

    const childObj = (x: unknown) =>
      visitObject(x, nextDepth, nesting + 1, activeRefs);
    const childSub = (x: unknown) =>
      visitSubschema(x, nextDepth, nesting + 1, activeRefs);

    // Object keywords
    if (
      kinds.includes("object") ||
      hasProperties ||
      value.additionalProperties !== undefined
    ) {
      const fields = hasProperties ? (value.properties as Schema) : {};
      const keys = Object.keys(fields).sort();
      if (keys.length > MAX_PROPERTIES) {
        throw new SchemaRejectError("definition_too_large");
      }
      for (const k of keys) {
        if (
          RESERVED_OBJECT_KEYS.has(k) ||
          blocked(k) ||
          !PROPERTY_NAME_RE.test(k)
        ) {
          throw new SchemaRejectError("unsafe_schema");
        }
      }

      const rawAdditional = value.additionalProperties;
      let pubAdditional: Subschema = false;
      let valAdditional: Subschema = false;
      if (typeof rawAdditional === "boolean") {
        pubAdditional = rawAdditional;
        valAdditional = rawAdditional;
      } else if (isPlainObject(rawAdditional)) {
        const projected = childObj(rawAdditional);
        pubAdditional = projected.pub;
        valAdditional = projected.val;
      }

      const pubProps: Schema = {};
      const valProps: Schema = {};
      for (const k of keys) {
        const projected = childSub(fields[k]);
        pubProps[k] = projected.pub;
        valProps[k] = projected.val;
      }

      // Required: reject secret/reserved keys; strip duplicates or undeclared fields cleanly.
      const requiredOut: string[] = [];
      if (Array.isArray(value.required)) {
        const seenReq = new Set<string>();
        const allowsExtra = pubAdditional !== false;
        for (const item of value.required) {
          if (typeof item !== "string") continue;
          if (RESERVED_OBJECT_KEYS.has(item) || blocked(item)) {
            throw new SchemaRejectError("unsafe_schema");
          }
          if (
            !PROPERTY_NAME_RE.test(item) ||
            seenReq.has(item) ||
            (!Object.hasOwn(fields, item) && !allowsExtra)
          ) {
            continue;
          }
          seenReq.add(item);
          requiredOut.push(item);
        }
      }
      requiredOut.sort();

      pub.properties = pubProps;
      val.properties = valProps;
      setBoth("required", requiredOut);
      pub.additionalProperties = pubAdditional;
      val.additionalProperties = valAdditional;

      const minP = isNonNegativeSafeInt(value.minProperties)
        ? value.minProperties
        : undefined;
      const maxP = isNonNegativeSafeInt(value.maxProperties)
        ? value.maxProperties
        : undefined;
      if (
        minP !== undefined &&
        maxP !== undefined &&
        minP <= maxP
      ) {
        setBoth("minProperties", minP);
        setBoth("maxProperties", maxP);
      } else if (minP !== undefined && maxP === undefined) {
        setBoth("minProperties", minP);
      } else if (maxP !== undefined && minP === undefined) {
        setBoth("maxProperties", maxP);
      }

      if (isPlainObject(value.dependentRequired)) {
        const depReq: Record<string, string[]> = {};
        for (const [depKey, depList] of Object.entries(value.dependentRequired)) {
          if (RESERVED_OBJECT_KEYS.has(depKey) || blocked(depKey)) {
            throw new SchemaRejectError("unsafe_schema");
          }
          if (!PROPERTY_NAME_RE.test(depKey) || !Array.isArray(depList)) {
            continue;
          }
          const cleanDeps: string[] = [];
          for (const d of depList) {
            if (typeof d !== "string") continue;
            if (RESERVED_OBJECT_KEYS.has(d) || blocked(d)) {
              throw new SchemaRejectError("unsafe_schema");
            }
            if (PROPERTY_NAME_RE.test(d) && !cleanDeps.includes(d)) {
              cleanDeps.push(d);
            }
          }
          if (cleanDeps.length > 0) {
            depReq[depKey] = cleanDeps.sort();
          }
        }
        if (Object.keys(depReq).length > 0) {
          setBoth("dependentRequired", depReq);
        }
      }
    }

    if (isPlainObject(value.propertyNames)) {
      const projected = childObj(value.propertyNames);
      pub.propertyNames = projected.pub;
      val.propertyNames = projected.val;
    }

    // Array keywords
    if (typeof value.items === "boolean") {
      setBoth("items", value.items);
    } else if (isPlainObject(value.items)) {
      const projected = childObj(value.items);
      pub.items = projected.pub;
      val.items = projected.val;
    } else if (Array.isArray(value.items) && value.items.length > 0) {
      // Draft-07 tuple `items: [...]` -> JSON Schema 2020-12 `prefixItems`
      const pubTuple: Subschema[] = [];
      const valTuple: Subschema[] = [];
      for (const el of value.items.slice(0, MAX_ALTERNATIVES)) {
        if (typeof el === "boolean" || isPlainObject(el)) {
          const projected = childSub(el);
          pubTuple.push(projected.pub);
          valTuple.push(projected.val);
        }
      }
      if (pubTuple.length > 0) {
        pub.prefixItems = pubTuple;
        val.prefixItems = valTuple;
      }
    }

    if (Array.isArray(value.prefixItems) && value.prefixItems.length > 0) {
      const pubPrefix: Subschema[] = [];
      const valPrefix: Subschema[] = [];
      for (const el of value.prefixItems.slice(0, MAX_ALTERNATIVES)) {
        if (typeof el === "boolean" || isPlainObject(el)) {
          const projected = childSub(el);
          pubPrefix.push(projected.pub);
          valPrefix.push(projected.val);
        }
      }
      if (pubPrefix.length > 0) {
        pub.prefixItems = pubPrefix;
        val.prefixItems = valPrefix;
      }
    }

    if (typeof value.uniqueItems === "boolean") {
      setBoth("uniqueItems", value.uniqueItems);
    }

    const minItems = isNonNegativeSafeInt(value.minItems)
      ? value.minItems
      : undefined;
    const maxItems = isNonNegativeSafeInt(value.maxItems)
      ? value.maxItems
      : undefined;
    if (minItems !== undefined && maxItems !== undefined && minItems <= maxItems) {
      setBoth("minItems", minItems);
      setBoth("maxItems", maxItems);
    } else if (minItems !== undefined && maxItems === undefined) {
      setBoth("minItems", minItems);
    } else if (maxItems !== undefined && minItems === undefined) {
      setBoth("maxItems", maxItems);
    }

    // String keywords
    const minLen = isNonNegativeSafeInt(value.minLength)
      ? value.minLength
      : undefined;
    const maxLen = isNonNegativeSafeInt(value.maxLength)
      ? value.maxLength
      : undefined;
    if (minLen !== undefined && maxLen !== undefined && minLen <= maxLen) {
      setBoth("minLength", minLen);
      setBoth("maxLength", maxLen);
    } else if (minLen !== undefined && maxLen === undefined) {
      setBoth("minLength", minLen);
    } else if (maxLen !== undefined && minLen === undefined) {
      setBoth("maxLength", maxLen);
    }

    if (
      typeof value.contentMediaType === "string" &&
      value.contentMediaType.length <= 128 &&
      !blocked(value.contentMediaType)
    ) {
      setBoth("contentMediaType", clip(value.contentMediaType, 128));
    }
    if (
      typeof value.contentEncoding === "string" &&
      value.contentEncoding.length <= 64 &&
      !blocked(value.contentEncoding)
    ) {
      setBoth("contentEncoding", clip(value.contentEncoding, 64));
    }

    // Numeric keywords
    const minVal = isFiniteNumber(value.minimum) ? value.minimum : undefined;
    const maxVal = isFiniteNumber(value.maximum) ? value.maximum : undefined;
    if (minVal !== undefined && maxVal !== undefined && minVal <= maxVal) {
      setBoth("minimum", minVal);
      setBoth("maximum", maxVal);
    } else if (minVal !== undefined && maxVal === undefined) {
      setBoth("minimum", minVal);
    } else if (maxVal !== undefined && minVal === undefined) {
      setBoth("maximum", maxVal);
    }
    if (isFiniteNumber(value.exclusiveMinimum)) {
      setBoth("exclusiveMinimum", value.exclusiveMinimum);
    }
    if (isFiniteNumber(value.exclusiveMaximum)) {
      setBoth("exclusiveMaximum", value.exclusiveMaximum);
    }
    if (isFiniteNumber(value.multipleOf) && value.multipleOf > 0) {
      setBoth("multipleOf", value.multipleOf);
    }

    // Combinators (strip empty arrays cleanly instead of rejecting the tool)
    for (const combinator of ["anyOf", "oneOf", "allOf"] as const) {
      const rawBranches = value[combinator];
      if (!Array.isArray(rawBranches) || rawBranches.length === 0) continue;
      const pubBranches: Subschema[] = [];
      const valBranches: Subschema[] = [];
      for (const branch of rawBranches.slice(0, MAX_ALTERNATIVES)) {
        if (typeof branch === "boolean" || isPlainObject(branch)) {
          const projected = childSub(branch);
          pubBranches.push(projected.pub);
          valBranches.push(projected.val);
        }
      }
      if (pubBranches.length > 0) {
        pub[combinator] = pubBranches;
        val[combinator] = valBranches;
      }
    }

    if (typeof value.not === "boolean") {
      setBoth("not", value.not);
    } else if (isPlainObject(value.not)) {
      const projected = childObj(value.not);
      pub.not = projected.pub;
      val.not = projected.val;
    }

    // Enum & const (structural value constraints: reject if leaking secrets)
    if (Object.hasOwn(value, "const")) {
      if (unsafeValue(value.const, blocked)) {
        throw new SchemaRejectError("unsafe_schema");
      }
      setBoth("const", value.const);
    }
    if (
      Array.isArray(value.enum) &&
      value.enum.length > 0 &&
      value.enum.length <= MAX_ENUM_ITEMS
    ) {
      if (unsafeValue(value.enum, blocked)) {
        throw new SchemaRejectError("unsafe_schema");
      }
      setBoth("enum", value.enum);
    }

    // Format & RE2-only pattern
    let cleanFormat: string | undefined;
    if (typeof value.format === "string") {
      if (value.format.startsWith("local-pattern-") || blocked(value.format)) {
        throw new SchemaRejectError("unsafe_schema");
      }
      cleanFormat = value.format;
      setBoth("format", cleanFormat);
    }

    if (typeof value.description === "string" && !blocked(value.description)) {
      const clipped = clip(value.description, 100);
      if (clipped.length > 0) {
        setBoth("description", clipped);
      }
    }

    if (typeof value.pattern === "string") {
      if (blocked(value.pattern)) {
        throw new SchemaRejectError("unsafe_schema");
      }
      const nextDesc = [
        typeof pub.description === "string" ? pub.description : "",
        `Pattern: ${clip(value.pattern, 256)}`,
      ]
        .filter(Boolean)
        .join(" ");
      setBoth("description", nextDesc);
      try {
        const re = RE2JS.compile(value.pattern);
        const baseCheck =
          cleanFormat && Object.hasOwn(formats, cleanFormat)
            ? formats[cleanFormat]
            : undefined;
        const key = `local-pattern-${serial++}`;
        checks[key] = (text) =>
          (!baseCheck || baseCheck(text)) && re.matcher(text).find();
        val.format = key;
      } catch {
        // Non-RE2 syntax remains documentation only; never passed to JS RegExp.
      }
    }

    const isNullable = value.nullable === true && !isRoot;
    const pubProjected: Schema = isNullable
      ? { anyOf: [pub, { type: "null" }] }
      : pub;
    const valProjected: Schema = isNullable
      ? { anyOf: [val, { type: "null" }] }
      : val;

    // Permissive `default` annotation: strip if secret-bearing or failing type check, never kill the tool.
    if (value.default !== undefined && !unsafeValue(value.default, blocked)) {
      if (checkDefaultAgainst(valProjected, value.default, checks)) {
        pub.default = value.default;
        val.default = value.default;
      }
    }

    return { pub: pubProjected, val: valProjected };
  }

  try {
    const { pub: parameters, val: validationSchema } = visitObject(
      root,
      0,
      0,
      new Set<string>(),
    );
    if (Buffer.byteLength(JSON.stringify(parameters)) > MAX_PROJECTED_BYTES) {
      return { ok: false, reason: "definition_too_large" };
    }
    const validator = compile(validationSchema, { formats: checks });
    validators.set(parameters, validator);
    return { ok: true, parameters };
  } catch (error) {
    if (error instanceof SchemaRejectError) {
      return { ok: false, reason: error.reason };
    }
    if (error instanceof RangeError) {
      return { ok: false, reason: "definition_too_large" };
    }
    return { ok: false, reason: "unsafe_schema" };
  }
}

// Catalog copies are shallow; validator lifetime follows the reviewed parameters.
const validators = new WeakMap<Schema, ReturnType<typeof compile>>();
export function validatorFor(parameters: Schema) {
  const validator = validators.get(parameters);
  if (!validator) throw new Error("Unreviewed MCP parameters");
  return validator;
}
