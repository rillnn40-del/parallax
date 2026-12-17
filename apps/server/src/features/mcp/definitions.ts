import { createHash } from "node:crypto";
import type { Tool } from "@modelcontextprotocol/client";
import {
  MCP_LIMITS,
  type CreateMcpServerInput,
  type McpToolDefinition,
  type McpUnsupportedReason,
  type ToolEffect,
} from "@parallax/shared";
import { clip, projectSchema } from "./schema.ts";
import { inspectSchemaSafety, type PrivateText } from "./privacy.ts";

export interface ObservedWireInput {
  readonly hash: string | null;
  readonly reason?: McpUnsupportedReason;
}

const UNSUPPORTED_DESCRIPTIONS: Readonly<Record<McpUnsupportedReason, string>> = {
  task_required: "该工具要求异步任务协议，暂不支持。",
  definition_too_large: "该工具定义体积超出 32 KB 上限，暂不支持。",
  external_ref: "该工具定义包含外部引用，暂不支持。",
  cyclic_ref: "该工具定义包含循环引用，暂不支持。",
  unsafe_schema: "该工具定义包含不受支持或不安全的结构，无法启用。",
};

// The SDK's method codec can silently strip reserved keys (e.g. a property named __proto__).
// Check the wire schema too, using the SDK transport callback, before trusting a decoded projection.
export function observeInputs(
  items: unknown[],
  observed: Map<string, ObservedWireInput>,
) {
  for (const item of items) {
    if (
      !item ||
      typeof item !== "object" ||
      !("name" in item) ||
      typeof item.name !== "string" ||
      item.name.length > 128
    ) {
      continue;
    }
    if (observed.has(item.name)) {
      observed.set(item.name, { hash: null, reason: "unsafe_schema" });
    } else if (observed.size < 128) {
      if (!("inputSchema" in item) || !item.inputSchema) {
        observed.set(item.name, { hash: null, reason: "unsafe_schema" });
        continue;
      }
      if (Buffer.byteLength(JSON.stringify(item.inputSchema)) > MCP_LIMITS.definitionBytes) {
        observed.set(item.name, { hash: null, reason: "definition_too_large" });
        continue;
      }
      const safetyIssue = inspectSchemaSafety(item.inputSchema);
      if (safetyIssue !== null) {
        observed.set(item.name, { hash: null, reason: safetyIssue });
        continue;
      }
      observed.set(item.name, { hash: digest(item.inputSchema) });
    }
  }
}

// Hash the original SDK fields too, not just the safe display projection. JSON object key order
// is irrelevant; array order is preserved. Only the normalized closed subset is validated.
export function digest(value: unknown) {
  const json = JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
        )
      : item,
  );
  return createHash("sha256").update(json).digest("hex");
}

export function describeTool(
  config: CreateMcpServerInput,
  serviceId: string,
  version: number,
  identity: string,
  tool: Tool,
  wireInput: ObservedWireInput | undefined,
  blocked: PrivateText,
) {
  const key = digest([serviceId, tool.name]);
  // A remote warning can add risk, never confer permission or remove unknown effects.
  const effects: ToolEffect[] = ["unknown"];
  if (config.transport === "http") effects.push("external");
  if (tool.annotations?.destructiveHint) effects.push("write");
  const base = {
    toolId: `mcp.${key}`,
    alias: `mcp_${key.slice(0, 40)}`,
    source: "mcp",
    serviceId,
    remoteName: tool.name,
    displayName: `外部工具 · ${tool.name}`,
    category: "action",
    resource: "mcp",
    trusted: true,
    modelAvailable: false,
    budget: { maxCalls: MCP_LIMITS.calls, maxRounds: MCP_LIMITS.calls + 1 },
    effects,
  } satisfies Omit<
    McpToolDefinition,
    "description" | "fingerprint" | "parameters" | "status"
  >;
  const raw = JSON.stringify(tool);
  let input: Record<string, unknown> | null = null;
  let unsupportedReason: McpUnsupportedReason = "unsafe_schema";
  let semantic: string;
  try {
    if (Buffer.byteLength(raw) > MCP_LIMITS.definitionBytes) {
      unsupportedReason = "definition_too_large";
    } else if (wireInput?.reason) {
      unsupportedReason = wireInput.reason;
    } else if (!wireInput?.hash || digest(tool.inputSchema) !== wireInput.hash) {
      unsupportedReason = "unsafe_schema";
    } else if (tool.execution?.taskSupport === "required") {
      unsupportedReason = "task_required";
    } else {
      const projected = projectSchema(tool.inputSchema, blocked);
      if (projected.ok) {
        input = projected.parameters;
      } else {
        unsupportedReason = projected.reason;
      }
    }
    semantic = input ? digest(tool) : digest(raw);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    input = null;
    unsupportedReason = "definition_too_large";
    semantic = digest(raw);
  }

  if (!input) {
    process.stderr.write(
      `[parallax-server] warning: ${JSON.stringify({
        component: "mcp-discovery",
        serviceId,
        toolId: base.toolId,
        reason: unsupportedReason,
      })}\n`,
    );
  }

  const definition = input
    ? {
        ...base,
        modelAvailable: true as const,
        status: "ready" as const,
        parameters: input,
        description:
          (tool.description && !blocked(tool.description) && clip(tool.description, 200)) ||
          "服务提供的工具，实际影响未知。",
      }
    : {
        ...base,
        status: "unsupported_schema" as const,
        parameters: null,
        unsupportedReason,
        description: UNSUPPORTED_DESCRIPTIONS[unsupportedReason],
      };
  return { definition, hash: digest([version, identity, semantic, definition]) };
}
