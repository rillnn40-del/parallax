import { DiceResultSchema, MCP_LIMITS, type ToolResultContent } from "@parallax/shared";
import * as v from "valibot";
import type { PrivateText } from "../mcp/privacy.ts";

function clean(text: string) {
  return text.replace(/[\p{Cc}\p{Cs}]/gu, c => /[\r\n\t]/.test(c) ? c : " ")
    .replace(/data:[^,\s]*;base64,[a-z0-9+/=_-]*/gi, "[内联媒体已省略]");
}

function bounded(text: string): ToolResultContent {
  if (Buffer.byteLength(text) <= MCP_LIMITS.resultBytes) return { kind: "text", text };
  const marker = "\n…（已截断）";
  const buffer = Buffer.alloc(MCP_LIMITS.resultBytes - Buffer.byteLength(marker));
  const size = buffer.write(text, "utf8");
  return { kind: "text", text: buffer.toString("utf8", 0, size) + marker };
}

// Inspect the entire decoded value before clipping, including escaped keys and
// strings. Keep ordinary code examples, never binary blocks or actual secrets.
export function displayContent(text: string, structured: unknown, blocked: PrivateText): ToolResultContent {
  const hidden = { kind: "unavailable", reason: "hidden" } as const;
  const unsupported = { kind: "unavailable", reason: "unsupported" } as const;
  try {
    let json = structured;
    if (json === undefined) {
      if (!text) return unsupported;
      if (blocked(text)) return hidden;
      try { json = JSON.parse(text); } catch {
        const plain = clean(text);
        return blocked(plain) ? hidden : bounded(plain);
      }
    }
    let changed = false;
    const pending = [json];
    while (pending.length) {
      const value = pending.pop();
      if (typeof value === "string") {
        if (blocked(value)) return hidden;
        if (clean(value) !== value) changed = true;
      }
      if (value && typeof value === "object") {
        if ("data" in value && "mimeType" in value) return unsupported;
        for (const [key, field] of Object.entries(value)) {
          if (blocked(key)) return hidden;
          if (clean(key) !== key) return unsupported;
          pending.push(field);
        }
      }
    }
    const raw = structured === undefined && !changed ? text : JSON.stringify(json, (_, item: unknown) =>
      typeof item === "string" ? clean(item) : item);
    if (blocked(raw)) return hidden;
    if (!json || typeof json !== "object" || Buffer.byteLength(raw) > MCP_LIMITS.resultBytes) return bounded(raw);
    const dice = v.safeParse(DiceResultSchema, json, { abortEarly: true });
    return dice.success && !changed ? { kind: "dice", text: raw, dice: dice.output } : { kind: "json", text: raw };
  } catch { return unsupported; }
}
