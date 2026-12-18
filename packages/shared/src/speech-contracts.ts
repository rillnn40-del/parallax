import * as v from "valibot";

export const SPEECH_LIMITS = { maxChars: 4096, maxBytes: 16 * 1024 * 1024, timeoutMs: 90_000 } as const;
export const SPEECH_SAMPLE = "你好，很高兴见到你。今晚的风很轻，星光也很明亮。";
const id = v.pipe(v.string(), v.minLength(1), v.maxLength(128));
const version = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
const voice = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(120),
  v.regex(/^[\p{L}\p{N}_. @+:/-]+$/u));
const speed = v.pipe(v.number(), v.finite(), v.minValue(0.25), v.maxValue(4));
export const SpeechRangeSchema = v.picklist(["full", "dialogue"]);
export const SpeechPreferencesSchema = v.object({
  voice, speed, auto: v.boolean(), range: SpeechRangeSchema, version,
});
export const UpdateSpeechPreferencesSchema = v.strictObject({
  voice, speed, auto: v.boolean(), range: SpeechRangeSchema, expectedVersion: version,
});
const explicit = { requestId: v.union([v.pipe(v.string(), v.uuid()), v.pipe(v.string(), v.regex(/^[a-f0-9]{32}$/))]), confirmed: v.literal(true) };
export const StartSpeechSchema = v.variant("kind", [
  v.strictObject({ kind: v.literal("preview"), characterId: id, voice, speed, ...explicit }),
  v.strictObject({ kind: v.literal("message"), sessionId: id, nodeId: id, version, range: SpeechRangeSchema, ...explicit }),
  v.strictObject({ kind: v.literal("automatic"), sessionId: id, nodeId: id }),
]);
export const SpeechJobSchema = v.object({
  id, status: v.picklist(["running", "succeeded", "failed", "cancelled", "unknown"]),
  cached: v.boolean(), error: v.optional(v.string()),
});
export type SpeechRange = v.InferOutput<typeof SpeechRangeSchema>;
export type SpeechPreferences = v.InferOutput<typeof SpeechPreferencesSchema>;
export type UpdateSpeechPreferences = v.InferOutput<typeof UpdateSpeechPreferencesSchema>;
export type SpeechJob = v.InferOutput<typeof SpeechJobSchema>;
export type StartSpeech = v.InferOutput<typeof StartSpeechSchema>;
export const defaultSpeech: SpeechPreferences = { voice: "alloy", speed: 1, auto: false, range: "full", version: 0 };
