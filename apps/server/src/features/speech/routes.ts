import { StartSpeechSchema, UpdateSpeechPreferencesSchema } from "@parallax/shared";
import { Hono } from "hono";
import type { SqliteDb } from "../../db/database.ts";
import type { TaskTracker } from "../../lib/task-tracker.ts";
import { jsonValidator } from "../../lib/validate.ts";
import type { SpeechJobs } from "./jobs.ts";
import { voiceSettings, saveVoice } from "./preferences.ts";

export function speechRoutes(jobs: SpeechJobs, db: SqliteDb, tracker: TaskTracker) {
  return new Hono()
    .get("/characters/:id/speech", c => c.json(voiceSettings(db, c.req.param("id"))))
    .put("/characters/:id/speech", jsonValidator(UpdateSpeechPreferencesSchema, { sensitive: true }), c =>
      c.json(saveVoice(db, c.req.param("id"), c.req.valid("json")), 200))
    .post("/media/jobs/speech", jsonValidator(StartSpeechSchema, { sensitive: true }), c =>
      c.json(jobs.start(c.req.valid("json")), 202))
    .get("/media/jobs/speech/:id", c => {
      const job = jobs.get(c.req.param("id"), { sessionId: c.req.query("sessionId"), characterId: c.req.query("characterId") });
      return c.json(job, 200);
    })
    .delete("/media/jobs/speech/:id", c => c.json(jobs.cancel(c.req.param("id"), { sessionId: c.req.query("sessionId"), characterId: c.req.query("characterId") }), 200))
    .get("/media/jobs/speech/:id/audio", async c => {
      const audio = await tracker.track("speech-audio", jobs.audio(c.req.param("id"), { sessionId: c.req.query("sessionId"), characterId: c.req.query("characterId") }));
      return new Response(new Uint8Array(audio.bytes), { status: 200, headers: {
        "Cross-Origin-Resource-Policy": "same-origin", "Content-Type": audio.mime, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      }});
    });
}
