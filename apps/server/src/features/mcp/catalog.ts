import { randomBytes } from "node:crypto";
import { type McpToolDefinition, type OfflineMcpTool, OfflineMcpToolSchema, ToolDefinitionSchema } from "@parallax/shared";
import * as v from "valibot";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { type describeTool, digest } from "./definitions.ts";

const hex = ToolDefinitionSchema.entries.fingerprint;
const storedDigests = v.pipe(v.array(v.strictObject({
  toolId: OfflineMcpToolSchema.entries.toolId, remoteName: v.optional(OfflineMcpToolSchema.entries.remoteName),
  hash: hex, fingerprint: hex,
})), v.maxLength(128), v.check(items => new Set(items.map(item => item.toolId)).size === items.length));
export interface McpCatalog { revision: number; definitions: McpToolDefinition[] }

export function activeRevision(db: SqliteDb, id: string, securityVersion: number) {
  return db.prepare<[string, number], { revision: number }>(`SELECT coalesce(c.revision, 0) AS revision
    FROM mcp_servers s LEFT JOIN mcp_catalogs c ON c.server_id=s.id
    WHERE s.id=? AND s.security_version=? AND s.version=s.trusted_version`).get(id, securityVersion)?.revision;
}

/** Each successful list replaces the previous set. Only validated names and digests, never arguments or prose
 * on disk. A disappeared or changed definition gets a fresh grant token even on an A→B→A cycle. */
export function publishCatalog(db: SqliteDb, id: string, version: number, expected: number,
  discovered: ReturnType<typeof describeTool>[]): McpCatalog {
  const row = db.prepare<[string], { digests_json: string }>("SELECT digests_json FROM mcp_catalogs WHERE server_id=?").get(id);
  const previous = row ? v.parse(storedDigests, JSON.parse(row.digests_json), { abortEarly: true }) : [];
  const byId = new Map(previous.map(item => [item.toolId, item]));
  const digests: v.InferOutput<typeof storedDigests> = [];
  const definitions = discovered.map(({ definition, hash }) => {
    const { toolId } = definition;
    const old = byId.get(toolId);
    const fingerprint = old?.hash === hash ? old.fingerprint : randomBytes(32).toString("hex");
    digests.push({ toolId, hash, fingerprint, remoteName: definition.remoteName });
    return { ...definition, fingerprint };
  });
  const json = JSON.stringify(digests.sort((a, b) => a.toolId < b.toolId ? -1 : 1));
  const revision = runImmediateTransaction(db, conn => {
    if (activeRevision(conn, id, version) !== expected) {
      throw new AppError(409, "MCP_CATALOG_CONFLICT", "Service discovery changed. Reconnect to review its tools.");
    }
    if (row?.digests_json === json) return expected;
    conn.prepare(`INSERT INTO mcp_catalogs(server_id, revision, digests_json) VALUES (?,?,?)
      ON CONFLICT(server_id) DO UPDATE SET revision=excluded.revision, digests_json=excluded.digests_json`)
      .run(id, expected + 1, json);
    return expected + 1;
  });
  return { revision, definitions };
}

/** For management and publication checks only. Older digests lack a name until the next successful discovery. */
function* cachedTools(db: SqliteDb, live: readonly McpToolDefinition[], servers?: Set<string>) {
  const connected = new Set(live.map(tool => tool.serviceId));
  const stored = db.prepare<[{ servers: string | null }], { id: string; security_version: number; revision: number; digests_json: string }>(`
    SELECT s.id,s.security_version,c.revision,c.digests_json FROM mcp_catalogs c JOIN mcp_servers s ON s.id=c.server_id
    WHERE s.trusted_version=s.version AND (@servers IS NULL OR s.id IN (SELECT value FROM json_each(@servers))) ORDER BY s.id`);
  for (const { id, security_version, revision, digests_json } of stored.iterate({ servers: servers ? JSON.stringify([...servers]) : null })) {
    if (connected.has(id)) continue;
    const result = v.safeParse(storedDigests, JSON.parse(digests_json), { abortEarly: true });
    if (!result.success) continue;
    for (const { toolId, remoteName, fingerprint } of result.output) {
      if (!remoteName || toolId !== `mcp.${digest([id, remoteName])}`) continue;
      yield { serviceId: id, toolId, remoteName, fingerprint, securityVersion: security_version, revision };
    }
  }
}

/** Check service identity at publication; reading retained results never consults the catalog. */
export function resultIdentities(db: SqliteDb, servers: Set<string>) {
  return new Map(Array.from(cachedTools(db, [], servers), tool => [tool.toolId, tool]));
}

export function offlineTools(db: SqliteDb, live: readonly McpToolDefinition[]): OfflineMcpTool[] {
  return Array.from(cachedTools(db, live), ({ serviceId, toolId, remoteName }) => ({
    serviceId, toolId, remoteName, status: "offline", modelAvailable: false,
  }));
}

/** Scan at most once before taking the write lock. Recheck trust and revision inside the transaction. */
export function prepareRevocations(db: SqliteDb, ids: string[], live: readonly McpToolDefinition[]) {
  const wanted = new Set(ids.filter(id => v.is(OfflineMcpToolSchema.entries.toolId, id)));
  for (const tool of live) wanted.delete(tool.toolId);
  if (!wanted.size) return;
  const matches = new Map<string, { serviceId: string; securityVersion: number; revision: number; fingerprint: string }>();
  for (const tool of cachedTools(db, live)) {
    if (wanted.delete(tool.toolId)) matches.set(tool.toolId, tool);
    if (!wanted.size) break;
  }
  return (toolId: string) => {
    const tool = matches.get(toolId);
    if (tool && activeRevision(db, tool.serviceId, tool.securityVersion) === tool.revision) {
      return { toolId, fingerprint: tool.fingerprint };
    }
  };
}
