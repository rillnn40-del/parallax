import type { CreateMcpServerInput, McpUnsupportedReason } from "@parallax/shared";

export const RESERVED_OBJECT_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "prototype",
  "constructor",
]);

export function serviceSecrets(config: CreateMcpServerInput, apiKey?: string) {
  const values = config.transport === "http"
    ? [config.bearerToken, ...Object.values(config.headers ?? {})]
    : Object.entries(config.env).filter(([key, value]) =>
      /key|token|secret|passw|auth|credential|cookie|private/i.test(key) || value.length >= 16 ||
      (value.length >= 12 && /\d/.test(value) && /[a-z]/i.test(value))).map(([, value]) => value);
  return [...new Set([...values, apiKey].filter((s): s is string => !!s))].sort((a, b) => b.length - a.length);
}

export type PrivateText = (text: string) => boolean;
export const containsSecret = (secrets: readonly string[]): PrivateText => text => secrets.some(s => text.includes(s));

/**
 * Inspects a raw JSON Schema payload for wire-level safety violations:
 * - prototype pollution keys (`__proto__`, `prototype`, `constructor`) -> `unsafe_schema`
 * - non-local `$ref` (anything not starting with `#`) or dynamic/recursive refs -> `external_ref`
 * Local `$defs` / `definitions` and internal `#/...` pointers are permitted and resolved by `schema.ts`.
 */
export function inspectSchemaSafety(
  value: unknown,
): Extract<McpUnsupportedReason, "external_ref" | "unsafe_schema"> | null {
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const item = pending.pop();
    if (!item || typeof item !== "object") continue;
    if (seen.has(item)) continue;
    seen.add(item);
    for (const [key, child] of Object.entries(item)) {
      if (RESERVED_OBJECT_KEYS.has(key)) {
        return "unsafe_schema";
      }
      if (key === "$dynamicRef" || key === "$recursiveRef") {
        return "external_ref";
      }
      if (key === "$ref" && (typeof child !== "string" || !child.startsWith("#"))) {
        return "external_ref";
      }
      pending.push(child);
    }
  }
  return null;
}

// Walk decoded values as well as keys. In particular an open dictionary must not
// reintroduce reserved keys, or put its arbitrary keys in validation feedback.
export function unsafeValue(value: unknown, blocked: PrivateText, schema = false): boolean {
  if (schema && inspectSchemaSafety(value) !== null) return true;
  const pending = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string" && blocked(item)) return true;
    if (!item || typeof item !== "object") continue;
    if (seen.has(item)) continue;
    seen.add(item);
    for (const [key, child] of Object.entries(item)) {
      if (RESERVED_OBJECT_KEYS.has(key) || (!Array.isArray(item) && blocked(key))) {
        return true;
      }
      pending.push(child);
    }
  }
  return false;
}
