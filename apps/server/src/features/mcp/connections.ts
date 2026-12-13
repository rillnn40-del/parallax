import { MCP_LIMITS, type McpConnection, type McpToolDefinition } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { raceWithAbort, type LookupFn } from "../../lib/outbound.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import { activeRevision, type McpCatalog, publishCatalog } from "./catalog.ts";
import { MAX_CONNECTIONS, serverDisplayName, serverRevision, startupServers, trustedConfig } from "./servers.ts";
import { resolveSlotProvider } from "../providers/service.ts";
import { containsSecret } from "./privacy.ts";
import { DiscoverySession } from "./transport.ts";

interface Entry {
  securityVersion: number;
  state: McpConnection["state"];
  catalog?: McpCatalog;
  session: DiscoverySession;
  cancel: AbortController;
  failure: AbortController;
  closing?: Promise<void>;
  busy?: boolean;
  dirty?: boolean;
  syncing?: boolean;
  stale?: boolean;
}

const conflict = () => new AppError(409, "MCP_CONNECTION_CONFLICT", "Review the current service connection.");

/** Slots cover handshake, active sessions and teardown, including competing requests from other tabs. */
export class McpConnections {
  private readonly slots = new Map<string, Entry>();
  private readonly db: SqliteDb;
  private readonly tracker: TaskTracker;
  private readonly lookup?: LookupFn;
  private draining = false;
  private restored = false;

  constructor(db: SqliteDb, tracker: TaskTracker, lookup?: LookupFn) {
    this.db = db;
    this.tracker = tracker;
    this.lookup = lookup;
  }

  /** Called once after HTTP bind. Reserve synchronously so a subsequent disconnect always wins.
   * run() tracks each independent handshake and sanitizes failures; there is no retry queue. */
  restore() {
    if (this.restored || this.draining) return;
    this.restored = true;
    for (const { id, version } of startupServers(this.db)) {
      if (!this.slots.has(id)) void this.run(id, version, "connect", new AbortController().signal).catch(() => undefined);
    }
  }

  inspect(serverId: string, expectedVersion?: number): McpConnection {
    const { version, securityVersion } = serverRevision(this.db, serverId, expectedVersion);
    const entry = this.slots.get(serverId);
    if (!entry || entry.securityVersion !== securityVersion) return { serverId, version, state: "disconnected", tools: [] };
    if (entry.state !== "connected") return { serverId, version, state: entry.state, tools: [] };
    if (entry.stale) return { serverId, version, state: "connected", tools: [] };
    if (!entry.catalog || activeRevision(this.db, serverId, securityVersion) !== entry.catalog.revision) {
      return { serverId, version, state: "disconnected", tools: [] };
    }
    return { serverId, version, state: entry.state, tools: entry.catalog.definitions.map(t => ({ name: t.remoteName })) };
  }

  definitions(toolId?: string): McpToolDefinition[] {
    const tools: McpToolDefinition[] = [];
    for (const [id, entry] of this.slots) {
      if (entry.state === "connected" && !entry.stale && entry.catalog && activeRevision(this.db, id, entry.securityVersion) === entry.catalog.revision) {
        if (toolId) {
          const match = entry.catalog.definitions.find(t => t.toolId === toolId);
          if (match) return [match];
        } else tools.push(...entry.catalog.definitions);
      }
    }
    return tools.sort((a, b) => a.toolId < b.toolId ? -1 : 1);
  }

  /** A turn captures a specific connection generation, not just a reusable catalog fingerprint. */
  capture(toolId: string, fingerprint: string) {
    for (const [id, entry] of this.slots) {
      const def = entry.catalog?.definitions.find(t => t.toolId === toolId && t.fingerprint === fingerprint);
      if (entry.stale || entry.state !== "connected" || def?.status !== "ready") continue;
      const signal = entry.cancel.signal;
      const available = () => !signal.aborted && !entry.busy && !entry.stale && !entry.syncing && !entry.dirty && entry.state === "connected"
        && entry.catalog?.definitions.some(t => t.toolId === toolId && t.fingerprint === fingerprint) === true
        && activeRevision(this.db, id, entry.securityVersion) === entry.catalog?.revision;
      return {
        def, signal, available, blocked: containsSecret(entry.session.secrets()), serviceName: serverDisplayName(this.db, id),
        call: async (args: Record<string, unknown>, stop: AbortSignal, privateText: (text: string) => boolean) => {
          if (!available() || stop.aborted) throw conflict();
          entry.busy = true;
          // Drop a timed-out transport rather than reusing it for another side effect. Register
          // before the SDK so teardown also closes the HTTP credential path on cancellation.
          const cancel = () => { if (entry.state === "connected") void this.release(id); };
          stop.addEventListener("abort", cancel, { once: true });
          try {
            return await entry.session.call(def.remoteName, args, stop, privateText);
          } catch {
            throw conflict();
          } finally {
            stop.removeEventListener("abort", cancel);
            entry.busy = false;
            this.syncCatalog(id, entry);
          }
        },
      };
    }
    return null;
  }

  private reserve(id: string, version: number, refresh: boolean): Entry {
    if (this.draining) throw new AppError(503, "SERVER_DRAINING", "Server shutting down.");
    const { config, securityVersion } = trustedConfig(this.db, id, version);
    const active = this.slots.get(id);
    if (refresh) {
      if (active?.securityVersion !== securityVersion || active.state !== "connected" || active.busy || active.syncing) throw conflict();
      active.state = "refreshing";
      active.cancel.abort();
      active.cancel = new AbortController();
      return active;
    }
    if (active) throw conflict();
    if (this.slots.size >= MAX_CONNECTIONS) throw new AppError(429, "MCP_CONNECTION_LIMIT", "Disconnect another service first.");
    const failure = new AbortController();
    const session = new DiscoverySession(config, () => {
      failure.abort();
      if (this.slots.get(id) === entry && entry.state === "connected") void this.release(id);
    }, () => {
      entry.dirty = true;
      this.syncCatalog(id, entry);
    }, () => resolveSlotProvider(this.db, "chat")?.provider.apiKey);
    const entry: Entry = { securityVersion, session, state: "connecting", cancel: new AbortController(), failure };
    this.slots.set(id, entry);
    return entry;
  }

  // Coalesce notifications. Never redispatch an action, reconnect or grant a
  // replacement definition. Unchanged fingerprints keep their live captures.
  private syncCatalog(id: string, entry: Entry) {
    if (!entry.dirty || entry.busy || entry.syncing || entry.state !== "connected" || this.draining) return;
    entry.syncing = true;
    entry.dirty = false;
    const signal = AbortSignal.any([entry.cancel.signal, entry.failure.signal, AbortSignal.timeout(MCP_LIMITS.discoveryMs)]);
    const expected = entry.catalog!.revision;
    const sync = async () => {
      try {
        const tools = await raceWithAbort(entry.session.discover(id, entry.securityVersion, signal), signal);
        signal.throwIfAborted();
        if (this.slots.get(id) !== entry) return;
        entry.catalog = publishCatalog(this.db, id, entry.securityVersion, expected, tools);
        entry.stale = false;
      } catch {
        // An ordinary list error invalidates the cached definitions, not the transport.
        entry.stale = true;
        if (signal.aborted && !entry.cancel.signal.aborted) await this.release(id);
      } finally {
        entry.syncing = false;
        this.syncCatalog(id, entry);
      }
    };
    this.tracker.track("mcp-list-change", sync());
  }

  async run(id: string, version: number, op: "connect" | "refresh" | "test", request: AbortSignal) {
    // Another runtime may have invalidated this slot. Only an explicit connect/test can replace it.
    const active = this.slots.get(id);
    if (op !== "refresh" && active?.state === "connected" && active.catalog
      && activeRevision(this.db, id, active.securityVersion) !== active.catalog.revision) {
      await this.release(id);
    }
    const entry = this.reserve(id, version, op === "refresh");
    const work = this.perform(id, entry, op, request);
    // The caller receives the sanitized failure. Do not log transport exceptions via TaskTracker.
    this.tracker.track("mcp-discovery", work.catch(() => undefined));
    return work;
  }

  private async perform(id: string, entry: Entry, op: "connect" | "refresh" | "test", request: AbortSignal) {
    const deadline = AbortSignal.timeout(MCP_LIMITS.discoveryMs);
    const signal = AbortSignal.any([deadline, request, entry.cancel.signal, entry.failure.signal]);
    try {
      signal.throwIfAborted();
      const expected = activeRevision(this.db, id, entry.securityVersion);
      if (expected === undefined || (entry.catalog && entry.catalog.revision !== expected)) throw conflict();
      if (op !== "refresh") await raceWithAbort(entry.session.open(signal, this.lookup), signal);
      signal.throwIfAborted();
      const discovered = op === "test" ? null
        : await raceWithAbort(entry.session.discover(id, entry.securityVersion, signal), signal);
      signal.throwIfAborted();
      if (activeRevision(this.db, id, entry.securityVersion) !== expected) throw conflict();
      if (this.slots.get(id) !== entry) throw conflict();
      if (discovered) {
        entry.catalog = publishCatalog(this.db, id, entry.securityVersion, expected, discovered);
        entry.stale = false;
        entry.state = "connected";
        this.syncCatalog(id, entry);
      } else await this.release(id, true);
      return this.inspect(id);
    } catch (error) {
      const cancelled = request.aborted || entry.cancel.signal.aborted;
      const timedOut = deadline.aborted;
      if (op === "refresh" && !signal.aborted && this.slots.get(id) === entry) {
        entry.stale = true;
        entry.state = "connected";
      } else if (this.slots.get(id) === entry) await this.release(id);
      if (cancelled) throw conflict();
      if (timedOut) throw new AppError(504, "MCP_TIMEOUT", "Service did not respond in time." + entry.session.diagnostic());
      if (error instanceof AppError && error.code.startsWith("MCP_")) throw error;
      throw new AppError(502, "MCP_CONNECTION_FAILED", "Service connection or discovery failed." + entry.session.diagnostic());
    }
  }

  release(id: string, terminate = false): Promise<void> {
    const entry = this.slots.get(id);
    if (!entry) return Promise.resolve();
    if (entry.closing) return entry.closing;
    entry.state = "closing";
    entry.cancel.abort();
    const stillTrusted = terminate && activeRevision(this.db, id, entry.securityVersion) !== undefined;
    const closing = entry.session.close(stillTrusted).catch(() => undefined).finally(() => {
      if (this.slots.get(id) === entry) this.slots.delete(id);
    });
    entry.closing = this.tracker.track("mcp-close", closing);
    return entry.closing;
  }

  async disconnect(id: string, version: number) {
    serverRevision(this.db, id, version);
    await this.release(id, true);
    return this.inspect(id);
  }

  shutdown() {
    this.draining = true;
    for (const id of this.slots.keys()) void this.release(id, true);
  }
}
