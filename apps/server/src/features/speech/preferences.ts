import {
  defaultSpeech, type SpeechPreferences, type UpdateSpeechPreferences, SpeechPreferencesSchema,
} from "@parallax/shared";
import * as v from "valibot";
import { runImmediateTransaction, type SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { boundProviderSecretMatcher } from "../providers/service.ts";

function defaultVoiceForBoundTts(db: SqliteDb): string {
  const binding = db.prepare("SELECT model_id FROM model_slot_bindings WHERE slot='tts'")
    .get() as { model_id: string } | undefined;
  const modelId = binding?.model_id?.trim() ?? "";
  if (/cosyvoice2-0\.5b/i.test(modelId)) {
    return `${modelId}:claire`;
  }
  return defaultSpeech.voice;
}

export function voiceSettings(db: SqliteDb, characterId: string): SpeechPreferences {
  const row = db.prepare(`SELECT c.is_neutral isNeutral,p.voice,p.speed,p.auto,p.range,p.version FROM characters c
    LEFT JOIN speech_preferences p ON p.character_id=c.id WHERE c.id=?`)
    .get(characterId) as (Omit<SpeechPreferences, "auto"> & { auto: number; isNeutral: number }) | undefined;
  if (!row) throw new AppError(404, "CHARACTER_NOT_FOUND", "找不到当前角色。");
  if (!row.version) {
    return { ...defaultSpeech, voice: defaultVoiceForBoundTts(db) };
  }
  return v.parse(SpeechPreferencesSchema, {
    voice: row.voice,
    speed: row.speed,
    auto: row.isNeutral ? false : row.auto === 1,
    range: row.range,
    version: row.version,
  });
}

export function saveVoice(db: SqliteDb, characterId: string, input: UpdateSpeechPreferences) {
  if (boundProviderSecretMatcher(db)(input.voice)) {
    throw new AppError(400, "SPEECH_VOICE_INVALID", "音色名称中不能包含凭据。");
  }
  return runImmediateTransaction(db, conn => {
    const target = conn.prepare("SELECT is_neutral isNeutral FROM characters WHERE id=?")
      .get(characterId) as { isNeutral: number } | undefined;
    if (!target) throw new AppError(404, "CHARACTER_NOT_FOUND", "找不到当前角色。");
    if (voiceSettings(conn, characterId).version !== input.expectedVersion) {
      throw new AppError(412, "SPEECH_SETTINGS_CHANGED", "声音设置已更新，请刷新后重试。");
    }
    const autoFlag = target.isNeutral ? 0 : Number(input.auto);
    conn.prepare(`INSERT INTO speech_preferences(character_id,voice,speed,auto,range,version)
      VALUES (?,?,?,?,?,1) ON CONFLICT(character_id) DO UPDATE SET voice=excluded.voice,speed=excluded.speed,
      auto=excluded.auto,range=excluded.range,version=version+1`)
      .run(characterId, input.voice, input.speed, autoFlag, input.range);
    return voiceSettings(conn, characterId);
  });
}
