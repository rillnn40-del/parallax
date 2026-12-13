import type { CreateMcpServerInput } from "@parallax/shared";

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

// Walk decoded values as well as keys. In particular an open dictionary must not
// reintroduce reserved keys, or put its arbitrary keys in validation feedback.
export function unsafeValue(value: unknown, blocked: PrivateText, schema = false): boolean {
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string" && blocked(item)) return true;
    if (!item || typeof item !== "object") continue;
    for (const [key, child] of Object.entries(item)) {
      if (["__proto__", "prototype", "constructor"].includes(key) || (!Array.isArray(item) && blocked(key)) ||
          (schema && ["$ref", "$recursiveRef", "$dynamicRef", "$defs", "definitions"].includes(key))) return true;
      pending.push(child);
    }
  }
  return false;
}
