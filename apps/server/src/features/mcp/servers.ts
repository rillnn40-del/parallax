import { isDeepStrictEqual } from "node:util";
import { isAbsolute } from "node:path";
import {
  hasMcpCommandMeta, hasMcpCredentialQuery, isMcpCommandName, MCP_LIMITS, CreateMcpServerInputSchema, type CreateMcpServerInput, type McpServerDto,
  type SetMcpTrustInput, type UpdateMcpPreferencesInput, type UpdateMcpServerInput,
} from "@parallax/shared";
import * as v from "valibot";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { maskApiKey } from "../../lib/credentials.ts";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import { parseOutboundTarget } from "../../lib/outbound.ts";

const MAX_SERVERS = 64;
export const MAX_CONNECTIONS = MCP_LIMITS.connections;
const SECRET_FLAG = /^--?(?:api[-_]?key|(?:access[-_]?|auth[-_]?)?token|password|secret|authorization)(?:[=:\s]|$)/i;

function isLocalAbsolutePath(path: string) {
  return process.platform === "win32" ? /^[a-z]:[\\/]/i.test(path) : isAbsolute(path);
}

type Row = {
  security_version: number; auto_connect: number;
  id: string; config_json: string; version: number; trusted_version: number | null; updated_at_ms: number;
};

function configOf(row: Row) {
  try {
    return normalize(v.parse(CreateMcpServerInputSchema, JSON.parse(row.config_json)));
  } catch {
    // Neither a JSON parser message nor a validation issue may echo persisted secrets in dev mode.
    throw new AppError(500, "MCP_CONFIG_INVALID", "Stored service configuration is invalid.");
  }
}

function dto(row: Row, config: CreateMcpServerInput): McpServerDto {
  const common = { id: row.id, version: row.version, trusted: row.trusted_version === row.version,
    updatedAtMs: row.updated_at_ms, autoConnect: row.auto_connect === 1, name: config.name };
  if (config.transport === "stdio") {
    return { ...common, transport: config.transport, command: config.command, cwd: config.cwd,
      args: config.args, envKeys: Object.keys(config.env).sort() };
  }
  return { ...common, transport: config.transport, url: config.url, useOutboundProxy: config.useOutboundProxy,
    headerKeys: Object.keys(config.headers ?? {}).sort(), hasBearerToken: Boolean(config.bearerToken), bearerTokenMask: maskApiKey(config.bearerToken ?? "") };
}

/** Registration is inert: no DNS, process, filesystem probes or discovery, even for trusted services. */
function normalize(input: CreateMcpServerInput, previous?: CreateMcpServerInput): CreateMcpServerInput {
  if (input.transport === "stdio") {
    if (hasMcpCommandMeta(input.command) || (!isMcpCommandName(input.command) && !isLocalAbsolutePath(input.command))
      || (input.cwd && !isLocalAbsolutePath(input.cwd))) {
      throw new AppError(400, "MCP_PATH_INVALID", "Use a command name or absolute program path and an optional absolute working directory.");
    }
    // Args are public review data. Credentials belong in the write-only environment instead.
    const values = new Set(Object.values(input.env).filter(Boolean));
    if (input.args.some(arg => SECRET_FLAG.test(arg) || values.has(arg))) {
      throw new AppError(400, "MCP_PUBLIC_ARGUMENT", "Keep credentials out of program arguments.");
    }
    return input;
  }
  let target: URL;
  try { target = parseOutboundTarget(input.url); } catch {
    throw new AppError(400, "MCP_TARGET_INVALID", "Invalid service endpoint.");
  }
  const local = target.hostname === "127.0.0.1" || target.hostname === "[::1]";
  const literalLoopback = /^https?:\/\/(?:127\.0\.0\.1|\[::1\])(?=[:/?]|$)/i.test(input.url);
  if (target.href.length > 2048 || hasMcpCredentialQuery(target) || target.href.includes("#") || target.hostname.endsWith(".")
    || (target.protocol !== "https:" && !local) || (local && (!literalLoopback || input.useOutboundProxy))) {
    throw new AppError(400, "MCP_TARGET_INVALID", "Use HTTPS or a direct loopback endpoint without credentials or fragment.");
  }
  let bearerToken = input.bearerToken;
  if (bearerToken === undefined && previous?.transport === "http" && previous.bearerToken) {
    if (previous.url !== target.href || previous.useOutboundProxy !== input.useOutboundProxy) {
      throw new AppError(400, "MCP_TOKEN_REQUIRED", "Replace or clear credentials when changing the endpoint or proxy.");
    }
    bearerToken = previous.bearerToken;
  }
  const old = previous?.transport === "http" ? previous : undefined;
  if (input.headers === undefined && old && Object.keys(old.headers ?? {}).length &&
      (old.url !== target.href || old.useOutboundProxy !== input.useOutboundProxy)) {
    throw new AppError(400, "MCP_HEADERS_REQUIRED", "Replace or clear headers for a changed target.");
  }
  const headers = input.headers ?? old?.headers ?? {};
  const secrets = [bearerToken, ...Object.values(headers)].filter((s): s is string => !!s);
  if (secrets.some(s => target.href.includes(s) || [...target.searchParams.values()].some(value => value.includes(s)))) {
    throw new AppError(400, "MCP_TARGET_INVALID", "Keep credentials out of the service URL.");
  }
  return { ...input, url: target.href, bearerToken: bearerToken ?? null, headers };
}

function current(db: SqliteDb, id: string, expectedVersion?: number) {
  const row = db.prepare<[string], Row>("SELECT * FROM mcp_servers WHERE id=?").get(id);
  if (!row) throw new AppError(404, "MCP_SERVER_NOT_FOUND", "Service not found.");
  if (expectedVersion !== undefined && row.version !== expectedVersion) throw new AppError(412, "MCP_VERSION_CONFLICT", "Service has changed. Review it again.");
  return row;
}

// Public versions guard edits. Only security revisions fence connections and tool fingerprints.
export function serverRevision(db: SqliteDb, id: string, expectedVersion?: number) {
  const row = current(db, id, expectedVersion);
  return { version: row.version, securityVersion: row.security_version };
}

export function serverDisplayName(db: SqliteDb, id: string) {
  return db.prepare<[string], { name: string }>(
    "SELECT json_extract(config_json, '$.name') AS name FROM mcp_servers WHERE id=?",
  ).get(id)?.name ?? "";
}

export function startupServers(db: SqliteDb) {
  return db.prepare<[number], { id: string; version: number }>(`SELECT id,version FROM mcp_servers
    WHERE auto_connect=1 AND trusted_version=version ORDER BY id LIMIT ?`).all(MCP_LIMITS.autoConnect);
}

export function trustedConfig(db: SqliteDb, id: string, version: number) {
  const row = current(db, id, version);
  if (row.trusted_version !== version) throw new AppError(403, "MCP_NOT_TRUSTED", "Review and trust this service first.");
  return { config: configOf(row), securityVersion: row.security_version };
}

export function listServers(db: SqliteDb) {
  return db.prepare<[], Row>("SELECT * FROM mcp_servers ORDER BY id").all().map(row => dto(row, configOf(row)));
}

export function createServer(db: SqliteDb, input: CreateMcpServerInput) {
  const normalized = normalize(input);
  const json = JSON.stringify(normalized);
  const id = createId("mcp");
  const row = runImmediateTransaction(db, conn => {
    const count = conn.prepare("SELECT count(*) FROM mcp_servers").pluck().get();
    if (Number(count) >= MAX_SERVERS) throw new AppError(409, "MCP_SERVER_LIMIT", "Service limit reached.");
    return conn.prepare<[string, string, number], Row>(`INSERT INTO mcp_servers(id,config_json,version,updated_at_ms)
      VALUES (?,?,1,?) RETURNING *`).get(id, json, Date.now());
  });
  return dto(row!, normalized);
}

// A display edit never has to round-trip write-only stdio environment values.
export function updateServer(db: SqliteDb, id: string, input: UpdateMcpServerInput | UpdateMcpPreferencesInput | SetMcpTrustInput) {
  const before = current(db, id, input.expectedVersion);
  const previous = configOf(before);
  const { expectedVersion, ...fields } = input;
  const config = "transport" in fields ? normalize(fields, previous)
    : "name" in fields && fields.name ? { ...previous, name: fields.name } : previous;
  const changed = !isDeepStrictEqual({ ...previous, name: config.name }, config);
  const wasTrusted = before.trusted_version === expectedVersion;
  const trusted = "trusted" in fields ? fields.trusted : wasTrusted && !changed;
  const requested = "autoConnect" in fields ? fields.autoConnect : undefined;
  if (requested && !trusted) throw new AppError(403, "MCP_NOT_TRUSTED", "Trust this service before enabling automatic connection.");
  const autoConnect = trusted && (requested ?? (before.auto_connect === 1));
  const version = expectedVersion + 1;
  const securityVersion = changed || trusted !== wasTrusted ? version : before.security_version;
  const json = JSON.stringify(config);
  const row = runImmediateTransaction(db, conn => {
    current(conn, id, expectedVersion);
    if (autoConnect && !before.auto_connect) {
      const count = conn.prepare("SELECT count(*) FROM mcp_servers WHERE auto_connect=1").pluck().get();
      if (Number(count) >= MCP_LIMITS.autoConnect) throw new AppError(429, "MCP_AUTO_CONNECT_LIMIT", "Automatic connection limit reached.");
    }
    if (securityVersion !== before.security_version) conn.prepare("DELETE FROM mcp_catalogs WHERE server_id=?").run(id);
    return conn.prepare<[string, number, number, number | null, number, number, string], Row>(`UPDATE mcp_servers SET
      config_json=?,version=?,security_version=?,trusted_version=?,auto_connect=?,updated_at_ms=? WHERE id=? RETURNING *`)
      .get(json, version, securityVersion, trusted ? version : null, Number(autoConnect), Date.now(), id);
  });
  return dto(row!, config);
}

export function deleteServer(db: SqliteDb, id: string, expectedVersion: number) {
  runImmediateTransaction(db, conn => {
    current(conn, id, expectedVersion);
    conn.prepare("DELETE FROM mcp_servers WHERE id=?").run(id);
  });
}
