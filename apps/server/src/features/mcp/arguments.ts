import { MCP_LIMITS } from "@parallax/shared";
import { validatorFor } from "./schema.ts";
import { unsafeValue, type PrivateText } from "./privacy.ts";

// Only walk the already-normalized, depth-bounded schema. Do not drop unknown
// fields, null array elements or required nulls: Pi must not coerce them.
interface Field {
  properties?: Record<string, Field>;
  required?: string[];
  items?: Field;
  additionalProperties?: boolean | Field;
  anyOf?: Field[];
  oneOf?: Field[];
}
function omitOptionalNulls(schema: Field, value: unknown): unknown {
  const variants = schema.anyOf ?? schema.oneOf;
  if (variants?.length && value !== null) {
    const structured = variants.filter(v => Array.isArray(value) ? v.items : v.properties);
    if (structured.length === 1) value = omitOptionalNulls(structured[0]!, value);
  }
  const items = schema.items;
  if (items && Array.isArray(value)) return value.map(item => omitOptionalNulls(items, item));
  if (!schema.properties || !value || typeof value !== "object" || Array.isArray(value)) return value;
  const out: Record<string, unknown> = { ...value };
  for (const [key, child] of Object.entries(schema.properties)) {
    if (!Object.hasOwn(out, key)) continue;
    if (out[key] === null && !schema.required?.includes(key)) delete out[key];
    else out[key] = omitOptionalNulls(child, out[key]);
  }
  if (typeof schema.additionalProperties === "object") {
    for (const key of Object.keys(out)) {
      if (!Object.hasOwn(schema.properties, key)) out[key] = omitOptionalNulls(schema.additionalProperties, out[key]);
    }
  }
  return out;
}

export function argumentGuard(parameters: Record<string, unknown>, reject: (message: string) => never, blocked: PrivateText) {
  const validator = validatorFor(parameters);
  const fits = (args: unknown) => {
    try { return Buffer.byteLength(JSON.stringify(args)) <= MCP_LIMITS.argumentBytes; }
    catch { return false; }
  };
  return {
    permitted: (args: unknown) => validator.check(args) && fits(args) && !unsafeValue(args, blocked),
    prepare(raw: unknown) {
      if (!fits(raw)) return reject(JSON.stringify({ error: "arguments_too_large", maxBytes: MCP_LIMITS.argumentBytes }));
      if (unsafeValue(raw, blocked)) return reject(JSON.stringify({ error: "invalid_arguments" }));
      const args = omitOptionalNulls(parameters, raw);
      if (validator.check(args)) return args;
      // pi-schema locates missing fields at their declared JSON pointers.
      // Unknown property names and all raw messages/values stay private.
      const fields = validator.errors(args).slice(0, 4).map(({ path, keyword }) => ({
        field: keyword !== "additionalProperties" && path && Object.hasOwn((parameters as Field).properties ?? {}, path.split("/")[1]!)
          ? path.split("/")[1] : undefined, reason: keyword,
      }));
      return reject(JSON.stringify({ error: "invalid_arguments", fields }));
    },
  };
}
