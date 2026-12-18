import { createHash } from "node:crypto";
import type { ImagePreferenceInput } from "@parallax/shared";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { boundProviderSecretMatcher, resolveSlotProvider } from "../providers/service.ts";
import { getSessionToolContext } from "../sessions/service.ts";
import { readApprovalMode } from "../tools/policy-store.ts";
import type { ActionGrant } from "../tools/policy.ts";

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const imageConflict = () => new AppError(409, "IMAGE_TARGET_CHANGED", "图片服务、授权或消息已变更，请重新确认。");
export const unsupported = () => new AppError(400, "IMAGE_MODEL_UNAVAILABLE", "请先绑定支持图片生成的 OpenAI 兼容模型。");
export const imageToolId = "media.generate";
export const manualImageId = "media.manual";

export function imageDestination(db: SqliteDb) {
  const slot = resolveSlotProvider(db, "image");
  if (!slot || slot.provider.kind !== "openai-compatible" || !slot.modelId) return null;
  const revisions = db.prepare(`SELECT p.version, b.updated_at_ms FROM provider_profiles p JOIN model_slot_bindings b
    ON b.provider_id=p.id WHERE b.slot='image'`).get();
  const id = hash([slot.provider.id, slot.provider.baseUrl, slot.provider.useOutboundProxy, slot.modelId, revisions]);
  return { ...slot, id, label: slot.provider.name.slice(0, 60) + " / " + slot.modelId.slice(0, 96) };
}

export function settings(db: SqliteDb, sessionId: string) {
  const ctx = getSessionToolContext(db, sessionId);
  if (!ctx) throw new AppError(404, "SESSION_NOT_FOUND", "未找到会话。");
  const slot = imageDestination(db);
  const pref = db.prepare("SELECT target,version FROM image_preferences WHERE session_id=?").get(sessionId) as
    { target: string | null; version: number } | undefined;
  const style = ctx.assistantProfile === "general" ? undefined :
    db.prepare("SELECT style,version FROM character_image_styles WHERE character_id=?").get(ctx.characterId) as
      { style: string; version: number } | undefined;
  const canGrant = ctx.assistantProfile !== "rp";
  return {
    target: slot?.label ?? null, canGrant, style: style?.style ?? "",
    targetVersion: hash([sessionId, slot?.id, pref?.version, style?.version]),
    allowModel: !!slot && canGrant && pref?.target === slot.id,
  };
}

export function savePreferences(db: SqliteDb, input: ImagePreferenceInput) {
  const { sessionId, style, targetVersion, allowModel } = input;
  return runImmediateTransaction(db, conn => {
    const previous = settings(conn, sessionId);
    if (previous.targetVersion !== targetVersion) throw imageConflict();
    const slot = imageDestination(conn);
    if (allowModel && (!previous.canGrant || !slot)) throw unsupported();
    const ctx = getSessionToolContext(conn, sessionId)!;
    if (boundProviderSecretMatcher(conn)(style) || (ctx.assistantProfile === "general" && style)) {
      throw new AppError(400, "IMAGE_STYLE_INVALID", "无法保存此角色绘图偏好。");
    }
    if (previous.style !== style) {
      conn.prepare(`INSERT INTO character_image_styles VALUES(?,?,1) ON CONFLICT(character_id)
        DO UPDATE SET style=excluded.style,version=version+1`).run(ctx.characterId, style);
    }
    conn.prepare(`INSERT INTO image_preferences VALUES(?,?,1) ON CONFLICT(session_id)
      DO UPDATE SET target=excluded.target,version=version+1`).run(sessionId, allowModel ? slot!.id : null);
    return settings(conn, sessionId);
  });
}

export function imageGrant(db: SqliteDb, sessionId: string, manual: boolean): ActionGrant | null {
  const ctx = getSessionToolContext(db, sessionId);
  if (!ctx?.leaf) return null;
  if (!manual && (ctx.assistantProfile === "rp" ||
    !db.prepare("SELECT 1 FROM image_preferences WHERE session_id=? AND target IS NOT NULL").get(sessionId))) return null;
  const config = settings(db, sessionId);
  if (!config.target || (!manual && !config.allowModel)) return null;
  const approval = readApprovalMode(db, sessionId);
  return {
    sessionId, mode: approval.mode, leaf: ctx.leaf, revision: ctx.revision,
    branchConfirmationRequired: ctx.branchConfirmationRequired, readOnly: false, resultAccess: undefined,
    toolId: manual ? manualImageId : imageToolId, displayName: "生成图片",
    fingerprint: hash(["generate_image", config.targetVersion]),
    version: hash([config.targetVersion, approval.version]),
  };
}
