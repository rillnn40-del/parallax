import {
  CreateProgramInputSchema,
  TrustProgramInputSchema,
  UpdateProgramInputSchema,
  UpdateSessionProgramsInputSchema,
} from "@parallax/shared";
import { Hono } from "hono";
import type { SqliteDb } from "../../db/database.ts";
import { jsonValidator } from "../../lib/validate.ts";
import type { ExecutionService } from "../tools/executions.ts";
import {
  createProgram,
  deleteProgram,
  getProgram,
  getSessionPrograms,
  listPrograms,
  setProgramTrust,
  updateProgram,
  updateSessionPrograms,
  type ProgramStoreOptions,
} from "./store.ts";

export interface ProgramRoutesDeps {
  readonly db: SqliteDb;
  readonly executions: Pick<ExecutionService, "recheckPending">;
  readonly options?: ProgramStoreOptions;
}

export function createProgramRoutes({ db, executions, options }: ProgramRoutesDeps) {
  const app = new Hono()
    .get("/programs", (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json({
        programs: listPrograms(db),
        serverNowMs: Date.now(),
      });
    })
    .get("/programs/:id", (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json(getProgram(db, c.req.param("id")));
    })
    .post("/programs", jsonValidator(CreateProgramInputSchema), async (c) => {
      const input = c.req.valid("json");
      const created = await createProgram(db, input, options);
      c.header("Cache-Control", "private, no-store");
      return c.json(created, 201);
    })
    .patch("/programs/:id", jsonValidator(UpdateProgramInputSchema), async (c) => {
      const input = c.req.valid("json");
      const { program, policyChanged } = await updateProgram(
        db,
        c.req.param("id"),
        input,
        options,
      );
      if (policyChanged) executions.recheckPending();
      c.header("Cache-Control", "private, no-store");
      return c.json(program);
    })
    .post("/programs/:id/trust", jsonValidator(TrustProgramInputSchema), async (c) => {
      const input = c.req.valid("json");
      const updated = await setProgramTrust(
        db,
        c.req.param("id"),
        true,
        input.expectedVersion,
        options,
      );
      executions.recheckPending();
      c.header("Cache-Control", "private, no-store");
      return c.json(updated);
    })
    .post(
      "/programs/:id/revoke-trust",
      jsonValidator(TrustProgramInputSchema),
      async (c) => {
        const input = c.req.valid("json");
        const updated = await setProgramTrust(
          db,
          c.req.param("id"),
          false,
          input.expectedVersion,
          options,
        );
        executions.recheckPending();
        c.header("Cache-Control", "private, no-store");
        return c.json(updated);
      },
    )
    .delete("/programs/:id", (c) => {
      deleteProgram(db, c.req.param("id"));
      executions.recheckPending();
      c.header("Cache-Control", "private, no-store");
      return c.json({ deleted: true as const });
    })
    .get("/sessions/:id/programs", (c) => {
      c.header("Cache-Control", "private, no-store");
      return c.json(getSessionPrograms(db, c.req.param("id")));
    })
    .patch(
      "/sessions/:id/programs",
      jsonValidator(UpdateSessionProgramsInputSchema),
      (c) => {
        const input = c.req.valid("json");
        const updated = updateSessionPrograms(db, c.req.param("id"), input);
        executions.recheckPending();
        c.header("Cache-Control", "private, no-store");
        return c.json(updated);
      },
    );

  return app;
}
