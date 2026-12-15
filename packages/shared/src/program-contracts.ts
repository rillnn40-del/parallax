import * as v from "valibot";

export const PROGRAM_LIMITS = {
  maxPrograms: 32,
  maxArgs: 16,
  maxArgLength: 256,
  maxNameLength: 64,
  maxPathLength: 1024,
  maxTurnCalls: 2,
  defaultTimeoutMs: 15_000,
  minTimeoutMs: 1_000,
  maxTimeoutMs: 60_000,
  maxOutputBytes: 16_384,
} as const;

const safeInt = v.pipe(v.number(), v.safeInteger());

export const ProgramLaunchModeSchema = v.picklist(["managed", "launch"]);
export type ProgramLaunchMode = v.InferOutput<typeof ProgramLaunchModeSchema>;

export const ProgramRunOutcomeSchema = v.picklist([
  "exited",
  "launched",
  "timed_out",
  "unknown",
]);
export type ProgramRunOutcome = v.InferOutput<typeof ProgramRunOutcomeSchema>;

export const ProgramNameSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(PROGRAM_LIMITS.maxNameLength),
  v.regex(/^[^\p{Cc}\p{Cf}]+$/u),
);

export const ProgramPathInputSchema = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(PROGRAM_LIMITS.maxPathLength),
  v.regex(/^[^\p{Cc}]+$/u),
);

export const ProgramArgSchema = v.pipe(
  v.string(),
  v.maxLength(PROGRAM_LIMITS.maxArgLength),
  v.regex(/^[^\0\r\n]*$/),
);

export const ProgramArgsSchema = v.pipe(
  v.array(ProgramArgSchema),
  v.maxLength(PROGRAM_LIMITS.maxArgs),
);

export const ProgramTimeoutMsSchema = v.pipe(
  safeInt,
  v.minValue(PROGRAM_LIMITS.minTimeoutMs),
  v.maxValue(PROGRAM_LIMITS.maxTimeoutMs),
);

export const ProgramDtoSchema = v.strictObject({
  id: v.string(),
  name: ProgramNameSchema,
  executablePath: v.string(),
  workingDir: v.string(),
  args: ProgramArgsSchema,
  mode: ProgramLaunchModeSchema,
  timeoutMs: ProgramTimeoutMsSchema,
  enabled: v.boolean(),
  trusted: v.boolean(),
  exists: v.boolean(),
  version: v.pipe(safeInt, v.minValue(1)),
  securityVersion: v.pipe(safeInt, v.minValue(1)),
  createdAtMs: safeInt,
  updatedAtMs: safeInt,
});
export type ProgramDto = v.InferOutput<typeof ProgramDtoSchema>;

export const ProgramListResponseSchema = v.strictObject({
  programs: v.array(ProgramDtoSchema),
  serverNowMs: safeInt,
});
export type ProgramListResponse = v.InferOutput<typeof ProgramListResponseSchema>;

export const CreateProgramInputSchema = v.strictObject({
  name: ProgramNameSchema,
  executablePath: ProgramPathInputSchema,
  workingDir: ProgramPathInputSchema,
  args: v.optional(ProgramArgsSchema, []),
  mode: v.optional(ProgramLaunchModeSchema, "managed"),
  timeoutMs: v.optional(ProgramTimeoutMsSchema, PROGRAM_LIMITS.defaultTimeoutMs),
  enabled: v.optional(v.boolean(), true),
});
export type CreateProgramInput = v.InferInput<typeof CreateProgramInputSchema>;

export const UpdateProgramInputSchema = v.strictObject({
  expectedVersion: v.pipe(safeInt, v.minValue(1)),
  name: v.optional(ProgramNameSchema),
  executablePath: v.optional(ProgramPathInputSchema),
  workingDir: v.optional(ProgramPathInputSchema),
  args: v.optional(ProgramArgsSchema),
  mode: v.optional(ProgramLaunchModeSchema),
  timeoutMs: v.optional(ProgramTimeoutMsSchema),
  enabled: v.optional(v.boolean()),
});
export type UpdateProgramInput = v.InferInput<typeof UpdateProgramInputSchema>;

export const TrustProgramInputSchema = v.strictObject({
  expectedVersion: v.pipe(safeInt, v.minValue(1)),
});
export type TrustProgramInput = v.InferInput<typeof TrustProgramInputSchema>;

export const SessionProgramChoiceSchema = v.picklist([
  "inherit",
  "enabled",
  "disabled",
]);
export type SessionProgramChoice = v.InferOutput<typeof SessionProgramChoiceSchema>;

export const SessionProgramReasonSchema = v.picklist([
  "global_disabled",
  "untrusted",
  "session_disabled",
  "fork_default_off",
]);
export type SessionProgramReason = v.InferOutput<typeof SessionProgramReasonSchema>;

export const SessionProgramEntrySchema = v.strictObject({
  programId: v.string(),
  name: ProgramNameSchema,
  mode: ProgramLaunchModeSchema,
  argsCount: v.pipe(safeInt, v.minValue(0)),
  timeoutMs: ProgramTimeoutMsSchema,
  globalEnabled: v.boolean(),
  trusted: v.boolean(),
  exists: v.boolean(),
  choice: SessionProgramChoiceSchema,
  effective: v.boolean(),
  reason: v.nullable(SessionProgramReasonSchema),
});
export type SessionProgramEntry = v.InferOutput<typeof SessionProgramEntrySchema>;

export const SessionProgramsResponseSchema = v.strictObject({
  sessionId: v.string(),
  version: v.pipe(safeInt, v.minValue(1)),
  forkOptIn: v.boolean(),
  programs: v.array(SessionProgramEntrySchema),
  serverNowMs: safeInt,
});
export type SessionProgramsResponse = v.InferOutput<
  typeof SessionProgramsResponseSchema
>;

export const UpdateSessionProgramsInputSchema = v.strictObject({
  expectedVersion: v.pipe(safeInt, v.minValue(1)),
  changes: v.pipe(
    v.array(
      v.strictObject({
        programId: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
        choice: SessionProgramChoiceSchema,
      }),
    ),
    v.minLength(1),
    v.maxLength(PROGRAM_LIMITS.maxPrograms),
  ),
});
export type UpdateSessionProgramsInput = v.InferInput<
  typeof UpdateSessionProgramsInputSchema
>;

export const ProgramLaunchPreviewSchema = v.strictObject({
  kind: v.literal("program_launch"),
  programId: v.string(),
  programName: ProgramNameSchema,
  mode: ProgramLaunchModeSchema,
  argsCount: v.pipe(safeInt, v.minValue(0)),
  timeoutMs: ProgramTimeoutMsSchema,
});
export type ProgramLaunchPreview = v.InferOutput<
  typeof ProgramLaunchPreviewSchema
>;

export const ProgramRunRefSchema = v.strictObject({
  programId: v.string(),
  programName: ProgramNameSchema,
  mode: ProgramLaunchModeSchema,
  outcome: ProgramRunOutcomeSchema,
  exitCode: v.nullable(safeInt),
  durationMs: v.pipe(safeInt, v.minValue(0)),
  truncated: v.boolean(),
});
export type ProgramRunRef = v.InferOutput<typeof ProgramRunRefSchema>;

export const ProgramRunUnavailableReasonSchema = v.picklist([
  "program_revoked",
  "not_in_branch",
]);
export type ProgramRunUnavailableReason = v.InferOutput<
  typeof ProgramRunUnavailableReasonSchema
>;
