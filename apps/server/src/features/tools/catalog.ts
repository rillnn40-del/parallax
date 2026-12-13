import { createHash } from "node:crypto";
import { ToolDefinitionSchema, type ToolDefinition, type ToolRetrievalArm } from "@parallax/shared";
import * as v from "valibot";
import { DEFAULT_MAX_READ_CALLS, DEFAULT_MAX_SEARCH_CALLS, DEFAULT_MAX_TOOL_ROUNDS } from "../runtime/tool-budget.ts";
import { ACTOR_READ_DESCRIPTION, READ_ENTRY_SCHEMA, SEARCH_ARCHIVE_SCHEMA, SEARCH_DESCRIPTION } from "./knowledge-definitions.ts";

export const CLOCK_ID = "builtin.datetime";
export const READ_ID = "knowledge.read_entry";
export const SEARCH_ID = "knowledge.search_archive";

// Built-in definitions have a fixed property order; no request or card contributes fields.
function builtin(input: Omit<ToolDefinition, "source" | "serviceId" | "remoteName" | "trusted" | "fingerprint">) {
  const definition = { source: "builtin", serviceId: null, remoteName: null, trusted: true, ...input };
  const fingerprint = createHash("sha256").update(JSON.stringify(definition)).digest("hex");
  return Object.freeze(v.parse(ToolDefinitionSchema, { ...definition, fingerprint }));
}

export const catalog = Object.freeze([
  builtin({
    toolId: CLOCK_ID, alias: "datetime", displayName: "当前日期和时间", description: "读取本机当前时间（UTC）。",
    category: "action", resource: "clock", effects: ["read"], modelAvailable: true,
    parameters: { type: "object", properties: {}, additionalProperties: false },
    budget: { maxCalls: 1, maxRounds: 1 },
  }),
  builtin({
    toolId: READ_ID, alias: "read_entry", displayName: "精读条目", description: ACTOR_READ_DESCRIPTION,
    category: "knowledge", resource: "archive", effects: ["read"], modelAvailable: true,
    parameters: READ_ENTRY_SCHEMA, budget: { maxCalls: DEFAULT_MAX_READ_CALLS, maxRounds: DEFAULT_MAX_TOOL_ROUNDS },
  }),
  builtin({
    toolId: SEARCH_ID, alias: "search_archive", displayName: "检索档案", description: SEARCH_DESCRIPTION,
    category: "knowledge", resource: "archive", effects: ["read"], modelAvailable: true,
    parameters: SEARCH_ARCHIVE_SCHEMA, budget: { maxCalls: DEFAULT_MAX_SEARCH_CALLS, maxRounds: DEFAULT_MAX_TOOL_ROUNDS },
  }),
]);

export function armAllows(arm: ToolRetrievalArm, toolId: string): boolean {
  if (toolId === READ_ID) return arm === "catalog_read" || arm === "catalog_plus_search" || arm === "rewritten_hybrid";
  if (toolId === SEARCH_ID) return arm === "catalog_plus_search" || arm === "rewritten_hybrid";
  return false;
}
