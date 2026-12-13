import type { CharacterDto, CreateSessionInput } from "@parallax/shared";
import type { SqliteDb } from "../../db/database.ts";
import { AppError } from "../../lib/errors.ts";
import { createId } from "../../lib/ids.ts";
import { ensureNeutralCharacterInTx, getCharacterById, getDefaultPersona, listPersonas } from "../characters/service.ts";

export function assertPersonaExists(conn: SqliteDb, personaId: string): void {
  const personas = listPersonas(conn);
  if (!personas.some((p) => p.id === personaId)) {
    throw new AppError(404, "PERSONA_NOT_FOUND", "User persona not found.");
  }
}

export function resolveGreeting(character: CharacterDto, greetingIndex: number): string {
  const greetings = [character.firstMes, ...character.alternateGreetings];
  if (
    !Number.isInteger(greetingIndex) ||
    greetingIndex < 0 ||
    greetingIndex >= greetings.length
  ) {
    throw new AppError(
      400,
      "VALIDATION_FAILED",
      `Greeting index ${String(greetingIndex)} is out of bounds for this character.`,
    );
  }
  return greetings[greetingIndex] ?? "";
}

function resolvePersona(conn: SqliteDb, characterId: string, personaId?: string | null): string | null {
  if (personaId?.trim()) {
    assertPersonaExists(conn, personaId);
    return personaId;
  }
  const recent = conn.prepare<[string], { persona_id: string }>(
    `SELECT s.persona_id FROM sessions s
     INNER JOIN user_personas p ON p.id = s.persona_id
     WHERE s.character_id = ? AND s.persona_id IS NOT NULL
     ORDER BY s.updated_at_ms DESC, s.created_at_ms DESC, s.id DESC LIMIT 1`,
  ).get(characterId);
  return recent?.persona_id ?? getDefaultPersona(conn)?.id ?? null;
}

export function createSessionInTx(
  conn: SqliteDb,
  input: CreateSessionInput,
  nextWriteTimestampMs: () => number,
): string {
  const profile = input.assistantProfile ?? "rp";
  const general = input.assistantProfile === "general";
  const character = general
    ? ensureNeutralCharacterInTx(conn)
    : getCharacterById(conn, input.characterId);
  if (!character) {
    throw new AppError(404, "CHARACTER_NOT_FOUND", "Character not found.");
  }

  const resolvedPersonaId = general ? null : resolvePersona(conn, character.id, input.personaId);
  const requested = input.greetingIndex ?? 0;
  const effectiveGreetingIndex = requested > 0 && requested <= character.alternateGreetings.length ? requested : 0;
  const greetingText = general ? "" : resolveGreeting(character, effectiveGreetingIndex);

  const sessionId = createId("sess");
  const now = nextWriteTimestampMs();
  const rawTitle = input.title?.trim() ?? "";
  const title = rawTitle.length > 0 ? rawTitle : character.name;
  const samplingParamsJson = JSON.stringify({
    ...(general ? { memoryExtractionEnabled: false } : {}),
    ...input.samplingParams,
  });

  const shouldCreateRootGreeting = greetingText.trim().length > 0;
  const rootNodeId = shouldCreateRootGreeting ? createId("msg") : null;

  conn
    .prepare(
      `INSERT INTO sessions (
         id, character_id, assistant_profile, persona_id, title, active_leaf_id,
         sampling_params_json, version, created_at_ms, updated_at_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    )
    .run(
      sessionId,
      character.id,
      profile,
      resolvedPersonaId,
      title,
      rootNodeId,
      samplingParamsJson,
      now,
      now,
    );

  if (rootNodeId !== null) {
    conn
      .prepare(
        `INSERT INTO message_nodes (
           id, session_id, parent_id, role, content, sibling_index,
           greeting_index, starred, metadata_json, state_snapshot_json,
           episode_summary, memory_extracted_at, version, created_at_ms, updated_at_ms
         ) VALUES (?, ?, NULL, 'assistant', ?, 0, ?, 0, '{}', NULL, NULL, NULL, 1, ?, ?)`,
      )
      .run(
        rootNodeId,
        sessionId,
        greetingText,
        effectiveGreetingIndex,
        now,
        now,
      );
  }
  return sessionId;
}
