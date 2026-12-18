import { maskApiKey } from "../../lib/credentials.ts";
import { type ArchivistSourceSlot, type CreateProviderInput, type EffectiveArchivistSlot, type ModelSlot, type ModelSlotBindingDto, type ProviderKind, type ProviderProfileDto, type UpdateModelSlotInput, type UpdateProviderInput, getSlotUnsupportedReason } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { runImmediateTransaction } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import { type FetchImpl, type LookupFn, assertSafeOutboundUrl } from "../../lib/outbound.ts";

const ALL_SLOTS: readonly ModelSlot[] = [
  "chat",
  "director",
  "memory",
  "embedding",
  "rerank",
  "image",
  "tts",
];

export const FAUX_PROVIDER_ID = "prov_faux_dev";
export const FAUX_CHAT_MODEL = "parallax-faux-v1";
export const FAUX_EMBED_MODEL = "parallax-faux-embed-v1";
export const FAUX_RERANK_MODEL = "parallax-faux-rerank-v1";
export const FAUX_IMAGE_MODEL = "parallax-faux-image-v1";
export const ARCHIVIST_DEDICATED_TIMEOUT_MS = 10_000;
export const ARCHIVIST_CHAT_FALLBACK_TIMEOUT_MS = 10_000;
interface ProviderRow {
  id: string;
  name: string;
  kind: ProviderKind;
  base_url: string;
  api_key: string;
  default_model: string;
  use_outbound_proxy: number;
  extra_headers_json: string;
  is_builtin: number;
  version: number;
  created_at_ms: number;
  updated_at_ms: number;
}

interface SlotRow {
  slot: ModelSlot;
  provider_id: string | null;
  model_id: string;
  updated_at_ms: number;
}

export interface ProviderSecretRecord {
  readonly id: string;
  readonly name: string;
  readonly kind: ProviderKind;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly defaultModel: string;
  readonly useOutboundProxy: boolean;
  readonly isBuiltin: boolean;
}

export interface ProviderServiceDeps {
  readonly db: SqliteDb;
  readonly fetchImpl?: FetchImpl;
  readonly lookupFn?: LookupFn;
}

function rowToDto(row: ProviderRow): ProviderProfileDto {
  const trimmedKey = row.api_key.trim();
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.base_url,
    apiKeyMask: maskApiKey(trimmedKey),
    hasApiKey: trimmedKey.length > 0,
    defaultModel: row.default_model,
    useOutboundProxy: row.use_outbound_proxy === 1,
    isBuiltin: row.is_builtin === 1,
    version: row.version,
    createdAtMs: row.created_at_ms,
    updatedAtMs: row.updated_at_ms,
  };
}

function slotRowToDto(row: SlotRow): ModelSlotBindingDto {
  return {
    slot: row.slot,
    providerId: row.provider_id,
    modelId: row.model_id,
    updatedAtMs: row.updated_at_ms,
  };
}

export function ensureProviderBaseline(db: SqliteDb, devMode: boolean): void {
  const now = Date.now();
  runImmediateTransaction(db, (conn) => {
    for (const slot of ALL_SLOTS) {
      conn
        .prepare(
          `INSERT OR IGNORE INTO model_slot_bindings (slot, provider_id, model_id, updated_at_ms)
           VALUES (?, NULL, '', ?)`,
        )
        .run(slot, now);
    }

    if (devMode) {
      conn
        .prepare(
          `INSERT OR IGNORE INTO provider_profiles
            (id, name, kind, base_url, api_key, default_model, use_outbound_proxy, extra_headers_json, is_builtin, version, created_at_ms, updated_at_ms)
           VALUES (?, ?, 'faux', 'faux://local', '', ?, 0, '{}', 1, 1, ?, ?)`,
        )
        .run(
          FAUX_PROVIDER_ID,
          "本地开发模拟引擎",
          FAUX_CHAT_MODEL,
          now,
          now,
        );

      const defaultModels: Partial<Record<ModelSlot, string>> = {
        chat: FAUX_CHAT_MODEL,
        director: FAUX_CHAT_MODEL,
        memory: FAUX_CHAT_MODEL,
        embedding: FAUX_EMBED_MODEL,
        image: FAUX_IMAGE_MODEL,
      };

      for (const slot of ALL_SLOTS) {
        const defaultModel = defaultModels[slot];
        if (!defaultModel) {
          // Keep optional rerank unbound in --dev so naive faux overlap never masks real hybrid ranking.
          continue;
        }
        conn
          .prepare(
            `UPDATE model_slot_bindings
             SET provider_id = ?, model_id = ?, updated_at_ms = ?
             WHERE slot = ? AND provider_id IS NULL`,
          )
          .run(FAUX_PROVIDER_ID, defaultModel, now, slot);
      }
    } else {
      conn
        .prepare(
          `UPDATE model_slot_bindings
           SET provider_id = NULL, model_id = '', updated_at_ms = ?
           WHERE provider_id = ?`,
        )
        .run(now, FAUX_PROVIDER_ID);
    }
  });
}

export function listProviders(db: SqliteDb): ProviderProfileDto[] {
  const rows = db
    .prepare(
      "SELECT * FROM provider_profiles ORDER BY is_builtin DESC, created_at_ms ASC",
    )
    .all() as ProviderRow[];
  return rows.map(rowToDto);
}

export function getProviderWithSecret(
  db: SqliteDb,
  providerId: string,
): ProviderSecretRecord | null {
  const row = db
    .prepare("SELECT * FROM provider_profiles WHERE id = ?")
    .get(providerId) as ProviderRow | undefined;
  if (!row) {
    return null;
  }
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    baseUrl: row.base_url,
    apiKey: row.api_key,
    defaultModel: row.default_model,
    useOutboundProxy: row.use_outbound_proxy === 1,
    isBuiltin: row.is_builtin === 1,
  };
}

export interface ResolvedArchivistProvider {
  readonly provider: ProviderSecretRecord;
  readonly modelId: string;
  readonly sourceSlot: ArchivistSourceSlot;
  readonly timeoutMs: number;
  readonly isFallback: boolean;
}

export function listSlots(db: SqliteDb): ModelSlotBindingDto[] {
  const rows = db
    .prepare("SELECT slot, provider_id, model_id, updated_at_ms FROM model_slot_bindings")
    .all() as SlotRow[];
  const bySlot = new Map(rows.map((r) => [r.slot, slotRowToDto(r)]));
  const now = Date.now();
  const effectiveArchivistSlot = getEffectiveArchivistSlot(db);
  return ALL_SLOTS.map((slot) => {
    const base = bySlot.get(slot) ?? {
      slot,
      providerId: null,
      modelId: "",
      updatedAtMs: now,
    };
    return slot === "director" ? { ...base, effectiveArchivistSlot } : base;
  });
}

/** A public destination plus revision fences, never the credential or endpoint path. */
export function chatExchangeTarget(db: SqliteDb) {
  const row = db.prepare<[], { providerId: string; modelId: string; proxy: number; version: number; bound: number }>(`
    SELECT p.id providerId, coalesce(nullif(trim(b.model_id), ''), p.default_model) modelId,
      p.use_outbound_proxy proxy, p.version version, b.updated_at_ms bound
    FROM model_slot_bindings b JOIN provider_profiles p ON b.provider_id=p.id WHERE b.slot='chat'`).get();
  return row && { providerId: row.providerId, modelId: row.modelId, useOutboundProxy: !!row.proxy,
    version: row.version, bound: row.bound };
}

/** Only a predicate leaves the provider boundary. Empty bindings are legal, query errors are not. */
export function boundProviderSecretMatcher(db: SqliteDb): (text: string) => boolean {
  const rows = db.prepare<[], { value: string }>(`
    SELECT DISTINCT p.api_key AS value
    FROM model_slot_bindings b JOIN provider_profiles p ON p.id = b.provider_id
    WHERE length(trim(p.api_key)) > 0`).all();
  return text => rows.some(({ value }) => text.includes(value));
}

export function resolveSlotProvider(
  db: SqliteDb,
  slot: ModelSlot,
): { readonly provider: ProviderSecretRecord; readonly modelId: string } | null {
  const row = db
    .prepare(
      "SELECT slot, provider_id, model_id, updated_at_ms FROM model_slot_bindings WHERE slot = ?",
    )
    .get(slot) as SlotRow | undefined;
  if (!row || !row.provider_id) {
    return null;
  }
  const provider = getProviderWithSecret(db, row.provider_id);
  if (!provider) {
    return null;
  }
  return {
    provider,
    modelId: row.model_id.trim() || provider.defaultModel,
  };
}

/**
 * Resolves the auxiliary memory/index model slot using tiered fallback:
 * `director` (10s dedicated) -> `memory` (10s fallback) -> `chat` (10s fallback).
 */
export function resolveArchivistProvider(
  db: SqliteDb,
): ResolvedArchivistProvider | null {
  const director = resolveSlotProvider(db, "director");
  if (director) {
    return {
      ...director,
      sourceSlot: "director",
      timeoutMs: ARCHIVIST_DEDICATED_TIMEOUT_MS,
      isFallback: false,
    };
  }
  const memory = resolveSlotProvider(db, "memory");
  if (memory) {
    return {
      ...memory,
      sourceSlot: "memory",
      timeoutMs: ARCHIVIST_DEDICATED_TIMEOUT_MS,
      isFallback: true,
    };
  }
  const chat = resolveSlotProvider(db, "chat");
  if (chat) {
    return {
      ...chat,
      sourceSlot: "chat",
      timeoutMs: ARCHIVIST_CHAT_FALLBACK_TIMEOUT_MS,
      isFallback: true,
    };
  }
  return null;
}

export function getEffectiveArchivistSlot(
  db: SqliteDb,
): EffectiveArchivistSlot | null {
  const resolved = resolveArchivistProvider(db);
  if (!resolved) {
    return null;
  }
  return {
    sourceSlot: resolved.sourceSlot,
    providerId: resolved.provider.id,
    modelId: resolved.modelId,
    isFallback: resolved.isFallback,
  };
}

export function resolveDirectorProvider(
  db: SqliteDb,
): { readonly provider: ProviderSecretRecord; readonly modelId: string } | null {
  const resolved = resolveArchivistProvider(db);
  return resolved
    ? { provider: resolved.provider, modelId: resolved.modelId }
    : null;
}

export async function createProvider(
  deps: ProviderServiceDeps,
  input: CreateProviderInput,
): Promise<ProviderProfileDto> {
  await assertSafeOutboundUrl(input.baseUrl, {
    lookupFn: deps.lookupFn,
    allowFauxScheme: input.kind === "faux",
  });

  const id = createId("prov");
  const now = Date.now();
  const normalizedBaseUrl = input.baseUrl.trim().replace(/\/+$/, "");

  const created = runImmediateTransaction(deps.db, (conn) => {
    conn
      .prepare(
        `INSERT INTO provider_profiles
          (id, name, kind, base_url, api_key, default_model, use_outbound_proxy, extra_headers_json, is_builtin, version, created_at_ms, updated_at_ms)
         VALUES (?, ?, ?, ?, ?, ?, ?, '{}', 0, 1, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.kind,
        normalizedBaseUrl,
        input.apiKey.trim(),
        input.defaultModel,
        input.useOutboundProxy ? 1 : 0,
        now,
        now,
      );

    return conn
      .prepare("SELECT * FROM provider_profiles WHERE id = ?")
      .get(id) as ProviderRow;
  });

  return rowToDto(created);
}

export async function updateProvider(
  deps: ProviderServiceDeps,
  providerId: string,
  input: UpdateProviderInput,
): Promise<ProviderProfileDto> {
  const existing = deps.db
    .prepare("SELECT * FROM provider_profiles WHERE id = ?")
    .get(providerId) as ProviderRow | undefined;

  if (!existing) {
    throw new AppError(404, "PROVIDER_NOT_FOUND", "Provider profile not found.");
  }

  const nextKind = input.kind ?? existing.kind;
  const nextBaseUrl =
    input.baseUrl !== undefined
      ? input.baseUrl.trim().replace(/\/+$/, "")
      : existing.base_url;

  if (input.baseUrl !== undefined || input.kind !== undefined) {
    await assertSafeOutboundUrl(nextBaseUrl, {
      lookupFn: deps.lookupFn,
      allowFauxScheme: nextKind === "faux",
    });
  }

  const now = Date.now();
  const nextName = input.name ?? existing.name;
  const nextApiKey =
    input.apiKey !== undefined ? input.apiKey.trim() : existing.api_key;
  const nextDefaultModel = input.defaultModel ?? existing.default_model;
  const nextUseProxy =
    input.useOutboundProxy !== undefined
      ? input.useOutboundProxy
        ? 1
        : 0
      : existing.use_outbound_proxy;

  const updated = runImmediateTransaction(deps.db, (conn) => {
    if (input.expectedVersion !== undefined) {
      const result = conn
        .prepare(
          `UPDATE provider_profiles
           SET name = ?, kind = ?, base_url = ?, api_key = ?, default_model = ?, use_outbound_proxy = ?,
               version = version + 1, updated_at_ms = ?
           WHERE id = ? AND version = ?`,
        )
        .run(
          nextName,
          nextKind,
          nextBaseUrl,
          nextApiKey,
          nextDefaultModel,
          nextUseProxy,
          now,
          providerId,
          input.expectedVersion,
        );
      if (result.changes === 0) {
        throw new AppError(
          412,
          "CONFLICT_STALE_VERSION",
          "Provider profile was updated elsewhere; reload before saving.",
        );
      }
    } else {
      conn
        .prepare(
          `UPDATE provider_profiles
           SET name = ?, kind = ?, base_url = ?, api_key = ?, default_model = ?, use_outbound_proxy = ?,
               version = version + 1, updated_at_ms = ?
           WHERE id = ?`,
        )
        .run(
          nextName,
          nextKind,
          nextBaseUrl,
          nextApiKey,
          nextDefaultModel,
          nextUseProxy,
          now,
          providerId,
        );
    }

    return conn
      .prepare("SELECT * FROM provider_profiles WHERE id = ?")
      .get(providerId) as ProviderRow;
  });

  return rowToDto(updated);
}

export function deleteProvider(db: SqliteDb, providerId: string): void {
  const deleted = runImmediateTransaction(db, (conn) => {
    const res = conn
      .prepare("DELETE FROM provider_profiles WHERE id = ?")
      .run(providerId);
    return res.changes;
  });

  if (deleted === 0) {
    throw new AppError(404, "PROVIDER_NOT_FOUND", "Provider profile not found.");
  }
}

export function bindSlot(
  db: SqliteDb,
  slot: ModelSlot,
  input: UpdateModelSlotInput,
): ModelSlotBindingDto {
  const now = Date.now();
  return runImmediateTransaction(db, (conn) => {
    if (input.providerId !== null) {
      const existing = conn
        .prepare("SELECT id, kind FROM provider_profiles WHERE id = ?")
        .get(input.providerId) as
        | { id: string; kind: ProviderKind }
        | undefined;
      if (!existing) {
        throw new AppError(
          404,
          "PROVIDER_NOT_FOUND",
          "Cannot bind slot to an unknown provider.",
        );
      }
      const unsupportedReason = getSlotUnsupportedReason(existing.kind, slot);
      if (unsupportedReason !== null) {
        throw new AppError(
          400,
          "UNSUPPORTED_PROVIDER_SLOT",
          unsupportedReason,
        );
      }
    }

    const effectiveModelId = input.providerId === null ? "" : input.modelId;

    conn
      .prepare(
        `INSERT INTO model_slot_bindings (slot, provider_id, model_id, updated_at_ms)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(slot) DO UPDATE SET
           provider_id = excluded.provider_id,
           model_id = excluded.model_id,
           updated_at_ms = max(model_slot_bindings.updated_at_ms + 1, excluded.updated_at_ms)`,
      )
      .run(slot, input.providerId, effectiveModelId, now);

    const row = conn
      .prepare(
        "SELECT slot, provider_id, model_id, updated_at_ms FROM model_slot_bindings WHERE slot = ?",
      )
      .get(slot) as SlotRow;
    const dto = slotRowToDto(row);
    return slot === "director"
      ? { ...dto, effectiveArchivistSlot: getEffectiveArchivistSlot(conn) }
      : dto;
  });
}

export { probeProvider } from "./probe.ts";
