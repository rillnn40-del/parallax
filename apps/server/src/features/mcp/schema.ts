import { compile, type FormatCheck } from "@earendil-works/pi-schema";
import { formats } from "@earendil-works/pi-schema/formats";
import { RE2JS } from "re2js";
import * as v from "valibot";
import { unsafeValue, type PrivateText } from "./privacy.ts";

const types = v.picklist(["object", "array", "string", "integer", "number", "boolean", "null"]);
const count = v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(0)));
const bound = v.optional(v.pipe(v.number(), v.finite()));
const field = v.pipe(v.string(), v.regex(/^[a-zA-Z_][a-zA-Z0-9_.-]{0,127}$/));
const alternatives = v.optional(v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(32)));
const nodeSchema = v.object({
  type: v.optional(v.union([types, v.pipe(v.array(types), v.minLength(1), v.maxLength(7))])),
  description: v.optional(v.string()), nullable: v.optional(v.boolean()), default: v.optional(v.unknown()),
  const: v.optional(v.unknown()), enum: v.optional(v.pipe(v.array(v.unknown()), v.minLength(1), v.maxLength(256))),
  oneOf: alternatives, anyOf: alternatives,
  propertyNames: v.optional(v.unknown()),
  properties: v.optional(v.custom<Record<string, unknown>>(x => !!x && typeof x === "object" && !Array.isArray(x))),
  required: v.optional(v.pipe(v.array(field), v.maxLength(128))), additionalProperties: v.optional(v.unknown()),
  items: v.optional(v.unknown()), minItems: count, maxItems: count, minLength: count, maxLength: count,
  format: v.optional(v.string()), pattern: v.optional(v.string()), minimum: bound, maximum: bound,
  exclusiveMinimum: bound, exclusiveMaximum: bound,
});
const annotations = new Set(["$schema", "$id", "id", "title", "examples", "example", "readOnly", "writeOnly", "deprecated", "$comment"]);
export function clip(text: string, limit: number) {
  return Array.from(text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").trim()).slice(0, limit).join("");
}

type Schema = Record<string, unknown>;
// Only normalized schema nodes are copied. Never pass remote pattern strings to
// Pi's JS RegExp compiler. The execution validator uses private format hooks.
export function projectSchema(input: unknown, blocked: PrivateText) {
  if (unsafeValue(input, () => false, true)) return null;
  const checks: Record<string, FormatCheck> = { ...formats };
  let serial = 0;
  function visit(value: unknown, depth: number, nesting: number, validation: boolean): Schema {
    if (nesting > 12) throw new Error("Too many alternatives");
    const node = v.parse(nodeSchema, value, { abortEarly: true });
    for (const key of Object.keys(value as Schema)) {
      if (!Object.hasOwn(nodeSchema.entries, key) && !annotations.has(key) && !key.startsWith("x-")) throw new Error("Unsupported constraint");
    }
    const { nullable, pattern, description, properties, propertyNames, additionalProperties, items, anyOf, oneOf, ...rest } = node;
    const result: Schema = { ...rest };
    const kinds = Array.isArray(node.type) ? node.type : [node.type];
    if (!nesting && node.type !== "object") throw new Error("Expected object");
    if ((node.minLength ?? 0) > (node.maxLength ?? Infinity) || (node.minItems ?? 0) > (node.maxItems ?? Infinity)
      || (node.minimum ?? -Infinity) > (node.maximum ?? Infinity)) throw new Error("Invalid range");
    if (kinds.includes("object") || kinds.includes("array") || properties || items !== undefined) {
      if (++depth > 5) throw new Error("Too deep");
    }
    const child = (x: unknown) => visit(x, depth, nesting + 1, validation);
    if (kinds.includes("object") || properties || additionalProperties !== undefined) {
      const fields = properties ?? {};
      const keys = Object.keys(fields).sort();
      const required = node.required ?? [];
      if (keys.length > 128 || keys.some(k => !v.is(field, k) || blocked(k)) || new Set(required).size !== required.length ||
          required.some(k => blocked(k) || (!Object.hasOwn(fields, k) && !additionalProperties))) throw new Error("Invalid field");
      result.properties = Object.fromEntries(keys.map(k => [k, child(fields[k])]));
      result.required = required.toSorted();
      result.additionalProperties = additionalProperties === undefined ? false :
        typeof additionalProperties === "boolean" ? additionalProperties : child(additionalProperties);
    }
    // Key constraints take the same closed, RE2-backed path as string values.
    if (propertyNames !== undefined) result.propertyNames = child(propertyNames);
    if (items !== undefined) result.items = child(items);
    if (anyOf) result.anyOf = anyOf.map(child);
    if (oneOf) result.oneOf = oneOf.map(child);
    if (description && !blocked(description)) result.description = clip(description, 100);
    if (pattern !== undefined) {
      if (blocked(pattern)) throw new Error("Private pattern");
      result.description = [result.description, `Pattern: ${clip(pattern, 256)}`].filter(Boolean).join(" ");
      if (validation) {
        try {
          const re = RE2JS.compile(pattern);
          const check = node.format && Object.hasOwn(formats, node.format) ? formats[node.format] : undefined;
          const key = `local-pattern-${serial++}`;
          checks[key] = text => (!check || check(text)) && re.matcher(text).find();
          result.format = key;
        } catch { /* Non-RE2 syntax remains documentation only. */ }
      }
    }
    if (node.format?.startsWith("local-pattern-") || unsafeValue([node.const, node.enum, node.default, node.format], blocked)) throw new Error("Private annotation");
    if (nullable && !nesting) throw new Error("Root must be an object");
    const projected = nullable ? { anyOf: [result, { type: "null" }] } : result;
    if (validation && node.default !== undefined && !compile(projected, { formats: checks }).check(node.default)) {
      throw new Error("Invalid default");
    }
    return projected;
  }
  try {
    const parameters = visit(input, 0, 0, false);
    const validator = compile(visit(input, 0, 0, true), { formats: checks });
    validators.set(parameters, validator);
    return parameters;
  } catch { return null; }
}

// Catalog copies are shallow; validator lifetime follows the reviewed parameters.
const validators = new WeakMap<Schema, ReturnType<typeof compile>>();
export function validatorFor(parameters: Schema) {
  const validator = validators.get(parameters);
  if (!validator) throw new Error("Unreviewed MCP parameters");
  return validator;
}
