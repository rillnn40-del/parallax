import {
  type CatalogTool, type McpToolDefinition, type ToolPolicyEntry, type ToolPolicyResponse,
  UpdateApprovalModeInputSchema, type UpdateSessionToolPolicyInput,
} from "@parallax/shared";
import * as v from "valibot";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { createHash } from "node:crypto";
import { McpDeclarationBudget } from "../mcp/declaration-budget.ts";
import { offlineTools, prepareRevocations } from "../mcp/catalog.ts";
import { chatExchangeTarget } from "../providers/service.ts";
import { getSessionToolContext } from "../sessions/service.ts";
import { armAllows, catalog, CLOCK_ID } from "./catalog.ts";
import {
  type PolicyTarget, type Row, externalActionsOptIn, policyVersion, policyWriter,
  readApprovalMode, rows, saveApprovalModeInTx,
} from "./policy-store.ts";

function denial(
  def: Pick<CatalogTool, "source" | "fingerprint">,
  row: Row | undefined,
  defaultOn: boolean,
  reason: "global_disabled" | "character_disabled" | "session_disabled",
) {
  if (!row) return defaultOn ? null : reason;
  if (row.choice === "inherit") {
    if (!defaultOn) return reason;
    // A session override can re-open a previously disabled or forked tool.
    return def.source === "mcp" && row.fingerprint !== def.fingerprint ? "definition_changed" : null;
  }
  if (row.choice !== "enabled") return reason;
  return row.fingerprint === def.fingerprint ? null : "definition_changed";
}

type ExternalCatalog = () => readonly McpToolDefinition[];

// Fence only the in-flight turn, not future sessions or historical reads.
function destinationRevision(db: SqliteDb) {
  return createHash("sha256").update(JSON.stringify(chatExchangeTarget(db) ?? null)).digest("hex");
}

function resolve(db: SqliteDb, target: PolicyTarget, external?: ExternalCatalog) {
  // All three scopes must come from the same WAL snapshot, even with another writer.
  const read = () => resolveInTx(db, target, external ? [...catalog, ...external()] : catalog);
  return db.inTransaction ? read() : db.transaction(read)();
}

function resolveInTx(db: SqliteDb, target: PolicyTarget, definitions: readonly CatalogTool[]) {
  if (target.scope === "character") definitions = catalog;
  const session = target.scope === "session" ? getSessionToolContext(db, target.id) : null;
  if (target.scope === "session" && !session) {
    throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  }
  if (target.scope === "character" && !db.prepare("SELECT 1 FROM characters WHERE id = ? AND is_neutral = 0").get(target.id)) {
    throw new AppError(404, "CHARACTER_NOT_FOUND", "Character not found.");
  }
  const rp = session?.assistantProfile === "rp";
  const general = session?.assistantProfile === "general";
  const characterId = target.scope === "character" ? target.id : general ? undefined : session?.characterId;
  const ids = JSON.stringify(definitions.map(def => def.toolId));
  const global = rows(db, { scope: "global" }, ids);
  const character = characterId ? rows(db, { scope: "character", id: characterId }, ids) : null;
  const local = session ? rows(db, { scope: "session", id: session.id }, ids) : null;
  const current = local ?? character ?? global;
  const approval = session ? readApprovalMode(db, session.id) : null;
  const version = Math.max(approval?.version ?? 0, policyVersion(db, target));
  const revisions = new Map<string, string>();
  const hasExternal = session && definitions.some(def => def.source === "mcp");
  const requireOptIn = hasExternal && externalActionsOptIn(db, session.id);
  const destination = hasExternal ? destinationRevision(db) : undefined;
  const tools = definitions.map((def): ToolPolicyEntry => {
    const { toolId, fingerprint } = def;
    const knowledge = def.category === "knowledge";
    const g = global.get(toolId);
    const c = def.source === "mcp" ? undefined : character?.get(toolId);
    const s = local?.get(toolId);
    const defaultOff = def.source === "mcp" && requireOptIn && !s;
    const inheritSession = def.source === "mcp" ? !defaultOff : !general || toolId === CLOCK_ID;
    const unsupported = def.source === "mcp" && def.status !== "ready";
    const ignoreSessionKnowledge = rp && knowledge;
    revisions.set(toolId, (ignoreSessionKnowledge ? [g?.version, c?.version] : [g?.version, c?.version, s?.version]).join(":"));
    const blocked = denial(def, g, knowledge, "global_disabled")
      ?? (def.source !== "mcp" && character ? denial(def, c, knowledge, "character_disabled") : null)
      ?? (rp && !knowledge ? "session_disabled" : null)
      ?? (general && knowledge ? "retrieval_arm" : null)
      ?? (local && !ignoreSessionKnowledge ? denial(def, s, inheritSession, "session_disabled") : null)
      ?? (session && knowledge && !armAllows(session.arm, toolId)
        ? "retrieval_arm" : null);
    return {
      toolId, fingerprint, choice: ignoreSessionKnowledge ? "inherit" : (current.get(toolId)?.choice ?? (defaultOff ? "disabled" : "inherit")),
      effective: !blocked && !unsupported,
      ...(def.source === "mcp" && !blocked && !unsupported && g?.local_read_only ? { readOnly: true } : {}),
      modelAvailable: !blocked && def.modelAvailable,
      reason: blocked ?? (def.source === "builtin" && !def.modelAvailable ? "manual_only" : null),
    };
  });
  const budget = new McpDeclarationBudget();
  if (hasExternal) {
    definitions.forEach((def, i) => {
      if (def.source === "mcp" && tools[i]?.modelAvailable) budget.admit(def);
    });
  }
  const response: ToolPolicyResponse = {
    ...(budget.omitted ? { omittedMcpTools: budget.omitted } : {}),
    scope: target.scope, ownerId: target.scope === "global" ? null : target.id,
    ...(approval && session ? {
      approvalMode: approval.mode, branchConfirmationRequired: session.branchConfirmationRequired,
    } : {}),
    version, tools, serverNowMs: Date.now(),
  };
  return { response, revisions, session, approval, definitions, destination };
}

export function getToolPolicy(db: SqliteDb, target: PolicyTarget, external?: ExternalCatalog) {
  if (!external || target.scope === "character") return resolve(db, target).response;
  return db.transaction(() => {
    const live = external();
    const { response, session } = resolveInTx(db, target, [...catalog, ...live]);
    const previews = offlineTools(db, live);
    if (previews.length) {
      const choices = rows(db, target, JSON.stringify(previews.map(t => t.toolId)));
      const defaultOff = session && externalActionsOptIn(db, session.id);
      response.offlineMcpTools = previews.map(t => ({ ...t, effective: false,
        choice: choices.get(t.toolId)?.choice ?? (defaultOff ? "disabled" : "inherit"),
      }));
    }
    return response;
  })();
}

export function updateToolPolicy(db: SqliteDb, target: PolicyTarget, input: UpdateSessionToolPolicyInput, external?: ExternalCatalog) {
  const disabled = "changes" in input ? input.changes.filter(c => c.choice === "disabled").map(c => c.toolId) : [];
  const revocable = external && disabled.length ? prepareRevocations(db, disabled, external()) : undefined;
  return runImmediateTransaction(db, (conn) => {
    const definitions = external ? [...catalog, ...external()] : catalog;
    return applyPolicyInTx(conn, target, input, definitions, revocable);
  });
}

/** Both individual and multi-scope writes run these same preconditions in the caller's transaction. */
export function applyPolicyInTx(conn: SqliteDb, target: PolicyTarget, input: UpdateSessionToolPolicyInput,
  definitions: readonly CatalogTool[], revocable?: ReturnType<typeof prepareRevocations>) {
  // Version and owner checks do not need to materialize the entire live catalog twice.
  const current = resolveInTx(conn, target, catalog).response;
  if (input.expectedVersion !== current.version) {
    throw new AppError(412, "TOOL_POLICY_VERSION_CONFLICT", "Tool policy has changed. Refresh and retry.");
  }
  if ("approvalMode" in input) {
    if (target.scope !== "session" || !v.is(UpdateApprovalModeInputSchema, input)) {
      throw new AppError(400, "VALIDATION_FAILED", "Invalid session approval mode change.");
    }
    saveApprovalModeInTx(conn, target.id, input.approvalMode, current.version + 1);
    return resolveInTx(conn, target, definitions).response;
  }
  const save = policyWriter(conn, target, current.version + 1);
  const byId = new Map(definitions.map(tool => [tool.toolId, tool]));
  for (const change of input.changes) {
    if (target.scope === "character" && change.toolId.startsWith("mcp.")) {
      throw new AppError(400, "UNKNOWN_TOOL", "External tools have no character policy.");
    }
    const def = byId.get(change.toolId);
    if (change.readOnly !== undefined && (def?.source !== "mcp" || target.scope !== "global" ||
      change.choice !== "enabled" || def.status !== "ready" || def.effects.some(e => ["write", "execute", "billable"].includes(e)))) {
      throw new AppError(400, "VALIDATION_FAILED", "Only eligible global MCP grants accept a local read-only mark.");
    }
    if (!def) {
      const offline = change.choice === "disabled"
        ? revocable?.(change.toolId) : undefined;
      if (!offline) throw new AppError(400, "UNKNOWN_TOOL", "Unknown tool ID.");
      save(offline, "disabled");
      continue;
    }
    const resumeInheritance = def.source === "mcp" && target.scope === "session" && change.choice === "inherit";
    if ((change.choice === "enabled" || resumeInheritance) && change.fingerprint !== def.fingerprint) {
      throw new AppError(412, "TOOL_DEFINITION_CHANGED", "Review the current tool definition before enabling it.");
    }
    save(def, change.choice, change.readOnly);
  }
  const next = resolveInTx(conn, target, definitions).response;
  const allowed = new Set(next.tools.filter(t => t.effective).map(t => t.toolId));
  for (const change of input.changes) {
    if (change.choice === "enabled" && !allowed.has(change.toolId)) {
      throw new AppError(403, "TOOL_NOT_ALLOWED", "Tool is outside the allowed scope.");
    }
  }
  return next;
}

export function testDateTime(db: SqliteDb, id: string) {
  const policy = getToolPolicy(db, { scope: "session", id });
  if (!policy.tools.some((tool) => tool.toolId === CLOCK_ID && tool.effective)) {
    throw new AppError(403, "TOOL_NOT_ALLOWED", "Date and time access is disabled.");
  }
  const serverNowMs = Date.now();
  return { serverNowMs, iso: new Date(serverNowMs).toISOString() };
}

/** Keep a per-tool fence: a revoke followed by a grant must not revive an in-flight turn. */
export function snapshotKnowledge(db: SqliteDb, sessionId: string) {
  const target = { scope: "session", id: sessionId } as const;
  const initial = resolve(db, target);
  const grants = new Map(initial.response.tools
    .filter(entry => entry.modelAvailable && catalog.some(def => def.category === "knowledge" && def.toolId === entry.toolId))
    .map((entry) => [entry.toolId, entry.fingerprint]));
  return {
    sessionId,
    allows: (id: string) => grants.has(id),
    canExecute(alias: string): boolean {
      const def = catalog.find((tool) => tool.category === "knowledge" && tool.alias === alias);
      if (!def || grants.get(def.toolId) !== def.fingerprint) return false;
      const current = resolve(db, target);
      return initial.revisions.get(def.toolId) === current.revisions.get(def.toolId)
        && current.response.tools.some((entry) => entry.toolId === def.toolId && entry.modelAvailable);
    },
  };
}

// Older rows encode character:global:characterPolicy:session:approval:destination.
// Recover the original binding from immutable execution facts, not today's policy.
export function recordedAccess(version: string) {
  const parts = version.split(":");
  if (parts.length < 6) return;
  return resultAccess(parts.slice(0, -5).join(":"), parts.slice(-5, -2).join(":"), parts.at(-1)!);
}

function resultAccess(characterId: string, revisions: string, destination: string) {
  return createHash("sha256").update(JSON.stringify([characterId, revisions, destination])).digest("hex");
}

/** Publication is still a live disclosure: check global and session revisions, including revoke/re-enable. */
export function publicationAccess(db: SqliteDb, sessionId: string, toolId: string, fingerprint: string) {
  const session = getSessionToolContext(db, sessionId);
  if (!session) throw new AppError(404, "SESSION_NOT_FOUND", "Session not found.");
  if (session.assistantProfile === "rp") return;
  const ids = JSON.stringify([toolId]);
  const g = rows(db, { scope: "global" }, ids).get(toolId);
  const s = rows(db, { scope: "session", id: sessionId }, ids).get(toolId);
  const def = { source: "mcp", fingerprint } as const;
  const defaultOn = !!s || !externalActionsOptIn(db, sessionId);
  if (denial(def, g, false, "global_disabled") || denial(def, s, defaultOn, "session_disabled")) return;
  return resultAccess(session.characterId, [g?.version, null, s?.version].join(":"), destinationRevision(db));
}

/** Capture before prompt compilation. Scoped revisions fence revoke/re-enable and mode round trips. */
export function snapshotActions(db: SqliteDb, sessionId: string, external?: ExternalCatalog) {
  const { session, approval, response, revisions, definitions, destination } =
    resolve(db, { scope: "session", id: sessionId }, external);
  if (!session || !approval || session.assistantProfile === "rp") return [];
  const available = new Map(response.tools.filter(t => t.modelAvailable).map(t => [t.toolId, t]));
  return definitions.filter(def => def.category === "action" && def.trusted && available.has(def.toolId))
    .map(def => {
      const target = def.source === "mcp" ? destination : undefined;
      const revision = revisions.get(def.toolId)!;
      const version = [session.characterId, revision, approval.version, target].join(":");
      return {
        readOnly: available.get(def.toolId)?.readOnly === true,
        sessionId, mode: approval.mode, leaf: session.leaf, revision: session.revision,
        branchConfirmationRequired: session.branchConfirmationRequired, version,
        resultAccess: target ? resultAccess(session.characterId, revision, target) : undefined,
        fingerprint: def.fingerprint, toolId: def.toolId, displayName: def.displayName,
      };
    });
}
export function snapshotAction(db: SqliteDb, sessionId: string, toolId: string = CLOCK_ID, external?: ExternalCatalog) {
  return snapshotActions(db, sessionId, external).find(grant => grant.toolId === toolId) ?? null;
}
export type ActionGrant = NonNullable<ReturnType<typeof snapshotAction>>;
