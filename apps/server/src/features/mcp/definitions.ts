import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/client";
import { MCP_LIMITS, type CreateMcpServerInput, type McpToolDefinition, type ToolEffect } from "@parallax/shared";
import { clip, projectSchema } from "./schema.ts";
import { unsafeValue, type PrivateText } from "./privacy.ts";

// The SDK's method codec can silently strip reserved keys (e.g. a property named __proto__).
// Check the wire schema too, using the SDK transport callback, before trusting a decoded projection.
export function observeInputs(items: unknown[], observed: Map<string, string | null>) {
  for (const item of items) {
    if (!item || typeof item !== "object" || !("name" in item) || typeof item.name !== "string" || item.name.length > 128) continue;
    if (observed.has(item.name)) {
      observed.set(item.name, null);
    } else if (observed.size < 128) {
      const safe = "inputSchema" in item && item.inputSchema && Buffer.byteLength(JSON.stringify(item.inputSchema)) <= MCP_LIMITS.definitionBytes
        && !unsafeValue(item.inputSchema, () => false, true);
      observed.set(item.name, safe ? digest(item.inputSchema) : null);
    }
  }
}

// Hash the original SDK fields too, not just the safe display projection. JSON object key order
// is irrelevant; array order is preserved. Only the normalized closed subset is validated.
export function digest(value: unknown) {
  const json = JSON.stringify(value, (_key, item: unknown) => item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item);
  return createHash("sha256").update(json).digest("hex");
}

export function describeTool(config: CreateMcpServerInput, serviceId: string, version: number, identity: string,
  tool: Tool, wireHash: string | null | undefined, blocked: PrivateText) {
  const key = digest([serviceId, tool.name]);
  // A remote warning can add risk, never confer permission or remove unknown effects.
  const effects: ToolEffect[] = ["unknown"];
  if (config.transport === "http") effects.push("external");
  if (tool.annotations?.destructiveHint) effects.push("write");
  const base = {
    toolId: `mcp.${key}`, alias: `mcp_${key.slice(0, 40)}`, source: "mcp", serviceId, remoteName: tool.name,
    displayName: `外部工具 · ${tool.name}`, category: "action", resource: "mcp",
    trusted: true, modelAvailable: false, budget: { maxCalls: MCP_LIMITS.calls, maxRounds: MCP_LIMITS.calls + 1 },
    effects,
  } satisfies Omit<McpToolDefinition, "description" | "fingerprint" | "parameters" | "status">;
  const raw = JSON.stringify(tool);
  let input = null;
  let semantic: string;
  try {
    if (wireHash && Buffer.byteLength(raw) <= MCP_LIMITS.definitionBytes && digest(tool.inputSchema) === wireHash) {
      if (tool.execution?.taskSupport !== "required") input = projectSchema(tool.inputSchema, blocked);
    }
    semantic = input ? digest(tool) : digest(raw);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    input = null;
    semantic = digest(raw);
  }
  const definition = input ? {
    ...base, modelAvailable: true as const, status: "ready" as const, parameters: input,
    description: (tool.description && !blocked(tool.description) && clip(tool.description, 200)) || "服务提供的工具，实际影响未知。",
  } : {
    ...base, status: "unsupported_schema" as const, parameters: null, description: "暂不支持此工具的定义，无法启用。",
  };
  return { definition, hash: digest([version, identity, semantic, definition]) };
}
