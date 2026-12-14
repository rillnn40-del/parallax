import {
  SKILL_LIMITS,
  SkillDetailResponseSchema,
  SkillListResponseSchema,
  SessionSkillsResponseSchema,
  UpdateSessionSkillsInputSchema,
  UpdateSkillGlobalInputSchema,
  UpdateSkillSettingsInputSchema,
} from "@parallax/shared";
import { Hono } from "hono";
import * as v from "valibot";
import { AppError } from "../../lib/errors.ts";
import { jsonValidator } from "../../lib/validate.ts";
import { readSkillDocument } from "./scanner.ts";
import {
  type SkillStoreConfig,
  listSessionSkillsResponse,
  listSkillsResponse,
  scanConfiguredSkills,
  setGlobalSkillEnabled,
  toSkillSummaryDto,
  updateSessionSkillChoices,
  updateSkillSettings,
} from "./store.ts";

export function createSkillRoutes(config: SkillStoreConfig) {
  return new Hono()
    .get("/skills", (c) => {
      c.header("Cache-Control", "private, no-store");
      const payload = listSkillsResponse(config);
      return c.json(v.parse(SkillListResponseSchema, payload), 200);
    })
    .post("/skills/refresh", (c) => {
      c.header("Cache-Control", "private, no-store");
      const payload = listSkillsResponse(config);
      return c.json(v.parse(SkillListResponseSchema, payload), 200);
    })
    .patch(
      "/skills/settings",
      jsonValidator(UpdateSkillSettingsInputSchema),
      async (c) => {
        c.header("Cache-Control", "private, no-store");
        const input = c.req.valid("json");
        await updateSkillSettings(config.db, input);
        const payload = listSkillsResponse(config);
        return c.json(v.parse(SkillListResponseSchema, payload), 200);
      },
    )
    .get("/skills/:id", (c) => {
      c.header("Cache-Control", "private, no-store");
      const id = c.req.param("id");
      const ref = c.req.query("ref");
      const { scan, globalOverrides } = scanConfiguredSkills(config);
      const record = scan.skills.find((s) => s.id === id);
      if (!record) {
        throw new AppError(404, "SKILL_NOT_FOUND", "未找到指定的技能。");
      }
      const doc = readSkillDocument(record, ref, SKILL_LIMITS.maxPreviewChars, {
        stripFrontmatter: false,
      });
      const payload = {
        skill: toSkillSummaryDto(record, globalOverrides),
        activePath: doc.activePath,
        content: doc.content,
        truncated: doc.truncated,
        serverNowMs: Date.now(),
      };
      return c.json(v.parse(SkillDetailResponseSchema, payload), 200);
    })
    .patch(
      "/skills/:id",
      jsonValidator(UpdateSkillGlobalInputSchema),
      (c) => {
        c.header("Cache-Control", "private, no-store");
        const id = c.req.param("id");
        const input = c.req.valid("json");
        const { scan } = scanConfiguredSkills(config);
        const record = scan.skills.find((s) => s.id === id);
        if (!record) {
          throw new AppError(404, "SKILL_NOT_FOUND", "未找到指定的技能。");
        }
        setGlobalSkillEnabled(config.db, record.id, input.enabled);
        const { globalOverrides } = scanConfiguredSkills(config);
        return c.json(toSkillSummaryDto(record, globalOverrides), 200);
      },
    )
    .get("/sessions/:id/skills", (c) => {
      c.header("Cache-Control", "private, no-store");
      const sessionId = c.req.param("id");
      const payload = listSessionSkillsResponse(config, sessionId);
      return c.json(v.parse(SessionSkillsResponseSchema, payload), 200);
    })
    .patch(
      "/sessions/:id/skills",
      jsonValidator(UpdateSessionSkillsInputSchema),
      (c) => {
        c.header("Cache-Control", "private, no-store");
        const sessionId = c.req.param("id");
        const input = c.req.valid("json");
        updateSessionSkillChoices(config.db, sessionId, input);
        const payload = listSessionSkillsResponse(config, sessionId);
        return c.json(v.parse(SessionSkillsResponseSchema, payload), 200);
      },
    );
}
