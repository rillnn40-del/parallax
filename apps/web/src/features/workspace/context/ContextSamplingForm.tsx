import {
  DEFAULT_CONTEXT_BUDGET_TOKENS,
  DEFAULT_MAX_TOKENS,
  MAX_THINKING_BUDGET_TOKENS,
  type AssistantProfile,
  type MessageNodeDto,
  type ReasoningEffort,
  type SessionSamplingParams,
  type SessionSamplingParamsPatch,
  type SessionSummaryDto,
  type ThinkingOverheadSample,
  type ToolRetrievalArm,
  summarizeThinkingOverhead,
} from "@parallax/shared";
import { RotateCcw } from "lucide-react";
import {
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  ApiHttpError,
  apiClient,
  isConflictError,
  readApiJson,
} from "../../../lib/api.ts";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import {
  getAssistantProfileLabel,
  resolveSessionProfile,
} from "../shared/assistantProfile.ts";
import { DirtySaveBar } from "../shared/DirtySaveBar.tsx";
import {
  OaBadge,
  OaButton,
  OaInput,
  OaSelect,
  OaSwitch,
  OaTextarea,
} from "../shared/Primitives.tsx";
import {
  MEMORY_EXTRACTION_SWITCH_HINT,
  MEMORY_EXTRACTION_SWITCH_TITLE,
  REASONING_EFFORT_LABELS,
  REASONING_EFFORT_SELECT_OPTIONS,
  TOOL_INCLUDE_ST_KEYWORDS_HINT,
  TOOL_INCLUDE_ST_KEYWORDS_TITLE,
  TOOL_RETRIEVAL_ARM_HINT,
  TOOL_RETRIEVAL_ARM_OPTIONS,
  TOOL_RETRIEVAL_ARM_TITLE,
} from "../shared/copy.ts";
import { formatInteger } from "../shared/format.ts";
import { parseNullableNumberPatch } from "../shared/numberDraft.ts";
import {
  type DefaultThinkingPrefs,
  workspaceStorage,
} from "../shared/storage.ts";
import { useDirtySaveGuard } from "../shared/useDirtySaveGuard.ts";
import { useDraftRefresh } from "../shared/useDraftRefresh.ts";
import type { DirtyGuardHandler } from "../shell/WorkspaceShell.tsx";

function formatDefaultThinkingSummary(prefs: DefaultThinkingPrefs): string {
  const parts: string[] = [];
  if (prefs.reasoningEffort !== undefined) {
    parts.push(`推理深度 ${REASONING_EFFORT_LABELS[prefs.reasoningEffort]}`);
  }
  if (prefs.thinkingBudgetTokens !== undefined) {
    parts.push(
      prefs.thinkingBudgetTokens === 0
        ? "思考预算 关闭"
        : `思考预算 ${prefs.thinkingBudgetTokens.toLocaleString("en-US")}`,
    );
  }
  return parts.length > 0 ? parts.join(" · ") : "跟随模型默认";
}

type NumericParamKey =
  | "temperature"
  | "topP"
  | "maxTokens"
  | "contextBudgetTokens"
  | "thinkingBudgetTokens"
  | "presencePenalty"
  | "frequencyPenalty";

interface NumericFieldSpec {
  readonly key: NumericParamKey;
  readonly label: string;
  readonly hint: string;
  readonly placeholder: string;
  readonly min: number;
  readonly max: number;
  readonly integer: boolean;
  readonly decimals?: number;
}

const NUMERIC_FIELD_SPECS: readonly NumericFieldSpec[] = [
  {
    key: "temperature",
    label: "采样温度",
    hint: "0 – 2，越高文风越发散",
    placeholder: "留空使用默认",
    min: 0,
    max: 2,
    integer: false,
    decimals: 2,
  },
  {
    key: "topP",
    label: "核采样（Top-P）",
    hint: "0 – 1，候选词累计概率上限",
    placeholder: "留空使用默认",
    min: 0,
    max: 1,
    integer: false,
    decimals: 2,
  },
  {
    key: "maxTokens",
    label: "最大回复 Token",
    hint: `64 – 32,768（默认 ${formatInteger(DEFAULT_MAX_TOKENS)}，部分内置模型按自身上限；长篇或带思考模型建议 8,192 – 16,384）`,
    placeholder: `默认 ${formatInteger(DEFAULT_MAX_TOKENS)}`,
    min: 64,
    max: 32_768,
    integer: true,
  },
  {
    key: "contextBudgetTokens",
    label: "上下文预算 Token",
    hint: `1,024 – 131,072（默认 ${formatInteger(DEFAULT_CONTEXT_BUDGET_TOKENS)}）`,
    placeholder: `默认 ${formatInteger(DEFAULT_CONTEXT_BUDGET_TOKENS)}`,
    min: 1_024,
    max: 131_072,
    integer: true,
  },
  {
    key: "thinkingBudgetTokens",
    label: "思考预算 Token",
    hint: `0 – ${MAX_THINKING_BUDGET_TOKENS.toLocaleString("en-US")}（0 为关闭；留空跟随模型默认；仅支持档位的模型会自动折算为对应推理深度）`,
    placeholder: "留空跟随模型默认",
    min: 0,
    max: MAX_THINKING_BUDGET_TOKENS,
    integer: true,
  },
  {
    key: "presencePenalty",
    label: "存在惩罚",
    hint: "-2 – 2，鼓励引入新意象与话题（长篇建议 0.15 – 0.30；Anthropic 端点自动忽略）",
    placeholder: "留空使用默认",
    min: -2,
    max: 2,
    integer: false,
    decimals: 2,
  },
  {
    key: "frequencyPenalty",
    label: "频率惩罚",
    hint: "-2 – 2，抑制重复措辞与句尾（长篇建议 0.20 – 0.35；Anthropic 端点自动忽略）",
    placeholder: "留空使用默认",
    min: -2,
    max: 2,
    integer: false,
    decimals: 2,
  },
];

function formatDraftNumber(value: number | undefined): string {
  return value === undefined ? "" : String(value);
}

interface ParamsBaseline {
  readonly temperature: number | undefined;
  readonly topP: number | undefined;
  readonly maxTokens: number | undefined;
  readonly contextBudgetTokens: number | undefined;
  readonly thinkingBudgetTokens: number | undefined;
  readonly presencePenalty: number | undefined;
  readonly frequencyPenalty: number | undefined;
  readonly reasoningEffort: ReasoningEffort | undefined;
  readonly toolRetrievalArm: ToolRetrievalArm | undefined;
  readonly toolIncludeStKeywords: boolean;
  readonly memoryExtractionEnabled: boolean;
  readonly antiGodmodding: boolean;
  readonly directorsNote: string;
}

function toParamsBaseline(
  params: SessionSamplingParams,
  assistantProfile: AssistantProfile,
): ParamsBaseline {
  return {
    temperature: params.temperature,
    topP: params.topP,
    maxTokens: params.maxTokens,
    contextBudgetTokens: params.contextBudgetTokens,
    thinkingBudgetTokens: params.thinkingBudgetTokens,
    presencePenalty: params.presencePenalty,
    frequencyPenalty: params.frequencyPenalty,
    reasoningEffort: params.reasoningEffort,
    toolRetrievalArm: params.toolRetrievalArm,
    toolIncludeStKeywords: params.toolIncludeStKeywords !== false,
    memoryExtractionEnabled:
      assistantProfile === "general"
        ? params.memoryExtractionEnabled === true
        : params.memoryExtractionEnabled !== false,
    antiGodmodding: params.antiGodmodding ?? true,
    directorsNote: params.directorsNote ?? "",
  };
}

function toNumericDrafts(
  baseline: ParamsBaseline,
): Record<NumericParamKey, string> {
  return {
    temperature: formatDraftNumber(baseline.temperature),
    topP: formatDraftNumber(baseline.topP),
    maxTokens: formatDraftNumber(baseline.maxTokens),
    contextBudgetTokens: formatDraftNumber(baseline.contextBudgetTokens),
    thinkingBudgetTokens: formatDraftNumber(baseline.thinkingBudgetTokens),
    presencePenalty: formatDraftNumber(baseline.presencePenalty),
    frequencyPenalty: formatDraftNumber(baseline.frequencyPenalty),
  };
}

const GENERAL_NUMERIC_FIELD_SPECS = NUMERIC_FIELD_SPECS.filter(
  (spec) => spec.key !== "thinkingBudgetTokens",
);
const THINKING_BUDGET_FIELD_SPEC = NUMERIC_FIELD_SPECS.find(
  (spec) => spec.key === "thinkingBudgetTokens",
)!;

export interface ContextSamplingFormProps {
  readonly initialSession: SessionSummaryDto;
  readonly ancestry?: readonly MessageNodeDto[];
  readonly externalVersionBump?: number | null;
  readonly hasBusyLorePrefs?: boolean;
  readonly onFlushPendingLorePrefs?: () => Promise<number | null>;
  readonly isStreaming: boolean;
  readonly onReloadLatest: () => Promise<unknown>;
  readonly onRequestHardReload: () => void;
  readonly onSavedSession: () => Promise<void>;
  readonly onRegisterDirtyGuard: (handler: DirtyGuardHandler | null) => void;
}

export function ContextSamplingForm({
  initialSession,
  ancestry,
  externalVersionBump,
  hasBusyLorePrefs = false,
  onFlushPendingLorePrefs,
  isStreaming,
  onReloadLatest,
  onRequestHardReload,
  onSavedSession,
  onRegisterDirtyGuard,
}: ContextSamplingFormProps) {
  const toast = useAppToast();
  const assistantProfile = resolveSessionProfile(initialSession);
  const isGeneral = assistantProfile === "general";
  const isRp = assistantProfile === "rp";
  const [snapshot, setSnapshot] = useState(initialSession);
  const baseline = useMemo(
    () => toParamsBaseline(snapshot.samplingParams, assistantProfile),
    [snapshot, assistantProfile],
  );
  const [numericDrafts, setNumericDrafts] = useState(() => toNumericDrafts(baseline));
  const [reasoningEffort, setReasoningEffort] = useState<"" | ReasoningEffort>(baseline.reasoningEffort ?? "");
  const [toolRetrievalArm, setToolRetrievalArm] = useState<"" | ToolRetrievalArm>(baseline.toolRetrievalArm ?? "");
  const [toolIncludeStKeywords, setToolIncludeStKeywords] = useState(baseline.toolIncludeStKeywords);
  const [memoryExtractionEnabled, setMemoryExtractionEnabled] = useState(baseline.memoryExtractionEnabled);
  const [antiGodmodding, setAntiGodmodding] = useState(baseline.antiGodmodding);
  const [directorsNote, setDirectorsNote] = useState(baseline.directorsNote);
  const [isSaving, setIsSaving] = useState(false);
  const [conflictMessage, setConflictMessage] = useState<string | null>(null);
  const [defaultThinkingPrefs, setDefaultThinkingPrefs] =
    useState<DefaultThinkingPrefs>(() =>
      workspaceStorage.readDefaultThinkingPrefs(),
    );

  const thinkingOverhead = useMemo(() => {
    if (!ancestry || ancestry.length === 0) {
      return null;
    }
    const samples: ThinkingOverheadSample[] = [];
    for (const node of ancestry) {
      if (
        node.role !== "assistant" ||
        node.metadata.finishReason === "error" ||
        node.metadata.finishReason === "aborted"
      ) {
        continue;
      }
      const visibleText = node.content.trim();
      const thinkingChars = (node.metadata.thinking ?? "").trim().length;
      samples.push({
        visibleChars: visibleText.length,
        thinkingChars,
        reasoningTokens: node.metadata.reasoningTokens,
        completionTokens: node.metadata.completionTokens,
        visibleText,
      });
    }
    return summarizeThinkingOverhead(samples);
  }, [ancestry]);

  const parsedNumeric = useMemo(() => {
    const map = {} as Record<
      NumericParamKey,
      ReturnType<typeof parseNullableNumberPatch>
    >;
    for (const spec of NUMERIC_FIELD_SPECS) {
      map[spec.key] = parseNullableNumberPatch(numericDrafts[spec.key], {
        min: spec.min,
        max: spec.max,
        integer: spec.integer,
        ...(spec.decimals !== undefined ? { decimals: spec.decimals } : {}),
      });
    }
    return map;
  }, [numericDrafts]);

  const hasInvalidNumeric = useMemo(
    () => NUMERIC_FIELD_SPECS.some((spec) => !parsedNumeric[spec.key].valid),
    [parsedNumeric],
  );

  const directorsNoteTooLong = isRp && directorsNote.length > 2000;

  const { patch, isDirty } = useMemo(() => {
    const nextPatch: {
      temperature?: number | null;
      topP?: number | null;
      maxTokens?: number | null;
      contextBudgetTokens?: number | null;
      thinkingBudgetTokens?: number | null;
      presencePenalty?: number | null;
      frequencyPenalty?: number | null;
      reasoningEffort?: ReasoningEffort | null;
      toolRetrievalArm?: ToolRetrievalArm | null;
      toolIncludeStKeywords?: boolean | null;
      memoryExtractionEnabled?: boolean;
      antiGodmodding?: boolean;
      directorsNote?: string;
    } = {};
    let dirty = false;

    for (const spec of NUMERIC_FIELD_SPECS) {
      const key = spec.key;
      const baseVal = baseline[key];
      const rawDraft = numericDrafts[key];
      const parsed = parsedNumeric[key];
      if (!parsed.valid) {
        if (rawDraft !== formatDraftNumber(baseVal)) {
          dirty = true;
        }
        continue;
      }
      if (parsed.value === null) {
        if (baseVal !== undefined) {
          nextPatch[key] = null;
          dirty = true;
        }
      } else if (parsed.value !== undefined && parsed.value !== baseVal) {
        nextPatch[key] = parsed.value;
        dirty = true;
      }
    }

    const baseReasoning = baseline.reasoningEffort ?? "";
    if (reasoningEffort !== baseReasoning) {
      nextPatch.reasoningEffort =
        reasoningEffort === "" ? null : reasoningEffort;
      dirty = true;
    }

    if (!isGeneral) {
      const baseRetrievalArm = baseline.toolRetrievalArm ?? "";
      if (toolRetrievalArm !== baseRetrievalArm) {
        nextPatch.toolRetrievalArm =
          toolRetrievalArm === "" ? null : toolRetrievalArm;
        dirty = true;
      }

      if (toolIncludeStKeywords !== baseline.toolIncludeStKeywords) {
        nextPatch.toolIncludeStKeywords = toolIncludeStKeywords;
        dirty = true;
      }
    }

    if (memoryExtractionEnabled !== baseline.memoryExtractionEnabled) {
      nextPatch.memoryExtractionEnabled = memoryExtractionEnabled;
      dirty = true;
    }

    if (isRp) {
      if (antiGodmodding !== baseline.antiGodmodding) {
        nextPatch.antiGodmodding = antiGodmodding;
        dirty = true;
      }

      if (directorsNote !== baseline.directorsNote) {
        nextPatch.directorsNote = directorsNote;
        dirty = true;
      }
    }

    return {
      patch: nextPatch as SessionSamplingParamsPatch,
      isDirty: dirty,
    };
  }, [
    antiGodmodding,
    baseline,
    directorsNote,
    isGeneral,
    isRp,
    memoryExtractionEnabled,
    numericDrafts,
    parsedNumeric,
    reasoningEffort,
    toolIncludeStKeywords,
    toolRetrievalArm,
  ]);

  const applySession = useCallback((session: SessionSummaryDto, keepEdits = false) => {
    const next = toParamsBaseline(session.samplingParams, assistantProfile);
    const drafts = toNumericDrafts(next);
    // Preserve half-inputs and explicit clears only when resolving a conflict.
    if (keepEdits) {
      for (const { key } of NUMERIC_FIELD_SPECS) {
        if (key in patch || !parsedNumeric[key].valid) drafts[key] = numericDrafts[key];
      }
    }
    setSnapshot(session);
    setNumericDrafts(drafts);
    if (!keepEdits || !("reasoningEffort" in patch)) setReasoningEffort(next.reasoningEffort ?? "");
    if (!keepEdits || !("toolRetrievalArm" in patch)) setToolRetrievalArm(next.toolRetrievalArm ?? "");
    if (!keepEdits || !("toolIncludeStKeywords" in patch)) {
      setToolIncludeStKeywords(next.toolIncludeStKeywords);
    }
    if (!keepEdits || !("memoryExtractionEnabled" in patch)) {
      setMemoryExtractionEnabled(next.memoryExtractionEnabled);
    }
    if (!keepEdits || !("antiGodmodding" in patch)) setAntiGodmodding(next.antiGodmodding);
    if (!keepEdits || !("directorsNote" in patch)) setDirectorsNote(next.directorsNote);
    setConflictMessage(null);
  }, [assistantProfile, numericDrafts, parsedNumeric, patch]);
  const { expectedVersion, keepDraft, discard: handleDiscard } = useDraftRefresh(
    snapshot,
    initialSession,
    isDirty || isSaving || Boolean(conflictMessage),
    applySession,
  );

  // Derived version incorporates user-initiated pin/mute removals on this page with zero effect lag,
  // preserving dirty sampling drafts while preventing a false self-412 on subsequent save.
  const effectiveExpectedVersion =
    !conflictMessage &&
    externalVersionBump !== null &&
    externalVersionBump !== undefined &&
    externalVersionBump > expectedVersion
      ? externalVersionBump
      : expectedVersion;

  const canSave = !hasInvalidNumeric && !directorsNoteTooLong && !hasBusyLorePrefs;
  const saveDisabledReason = hasBusyLorePrefs
    ? "正在保存词条偏好…"
    : hasInvalidNumeric || directorsNoteTooLong
      ? "请先修正无效的参数输入"
      : undefined;

  const isSavingRef = useRef(false);
  const handleSave = useCallback(async (): Promise<boolean> => {
    if (isSavingRef.current) {
      return false;
    }
    if (!isDirty) {
      return true;
    }
    if (hasInvalidNumeric || directorsNoteTooLong) {
      toast.error("请先修正无效的参数输入。");
      return false;
    }
    isSavingRef.current = true;
    setIsSaving(true);
    try {
      const flushedVersion = onFlushPendingLorePrefs
        ? await onFlushPendingLorePrefs()
        : null;
      const resolvedExpectedVersion =
        !conflictMessage &&
        typeof flushedVersion === "number" &&
        flushedVersion > effectiveExpectedVersion
          ? flushedVersion
          : effectiveExpectedVersion;
      const res = await apiClient.api.sessions[":id"].$patch({
        param: { id: initialSession.id },
        json: {
          samplingParams: patch,
          expectedVersion: resolvedExpectedVersion,
        },
      });
      const updated = await readApiJson<SessionSummaryDto>(res);
      applySession(updated);
      await onSavedSession();
      toast.success("已保存当前会话采样参数");
      return true;
    } catch (err) {
      if (
        err instanceof ApiHttpError &&
        (err.status === 409 || err.code === "SESSION_STREAM_ACTIVE")
      ) {
        toast.error("当前对话正在生成回复，请等待完成后再保存参数。");
        return false;
      }
      if (isConflictError(err)) {
        setConflictMessage(
          "该会话已在别处更新，请刷新最新内容或保留本地草稿后重新保存。",
        );
        void onReloadLatest();
        return false;
      }
      toast.error(
        err instanceof Error && err.message.trim().length > 0
          ? err.message
          : "保存会话参数失败",
      );
      return false;
    } finally {
      isSavingRef.current = false;
      setIsSaving(false);
    }
  }, [
    applySession,
    conflictMessage,
    directorsNoteTooLong,
    effectiveExpectedVersion,
    hasInvalidNumeric,
    initialSession.id,
    isDirty,
    onFlushPendingLorePrefs,
    onReloadLatest,
    onSavedSession,
    patch,
    toast,
  ]);

  useDirtySaveGuard({
    label: "上下文与参数",
    isDirty,
    isSavingRef,
    onSave: handleSave,
    onDiscard: handleDiscard,
    onRegisterDirtyGuard,
  });

  const hasAnyOverride = useMemo(
    () =>
      NUMERIC_FIELD_SPECS.some(
        (spec) => numericDrafts[spec.key].trim().length > 0,
      ) ||
      reasoningEffort !== "" ||
      (!isGeneral && toolRetrievalArm !== ""),
    [isGeneral, numericDrafts, reasoningEffort, toolRetrievalArm],
  );

  const handleClearAllOverrides = () => {
    setNumericDrafts({
      temperature: "",
      topP: "",
      maxTokens: "",
      contextBudgetTokens: "",
      thinkingBudgetTokens: "",
      presencePenalty: "",
      frequencyPenalty: "",
    });
    setReasoningEffort("");
    if (!isGeneral) {
      setToolRetrievalArm("");
      setToolIncludeStKeywords(true);
    }
  };

  const hasSavedDefaultThinking =
    defaultThinkingPrefs.reasoningEffort !== undefined ||
    defaultThinkingPrefs.thinkingBudgetTokens !== undefined;
  const thinkingBudgetParsed = parsedNumeric.thinkingBudgetTokens;

  const handleSaveDefaultThinkingPrefs = () => {
    if (!thinkingBudgetParsed.valid) {
      toast.error("请先修正无效的思考预算后再设为默认。");
      return;
    }
    const nextPrefs: DefaultThinkingPrefs = {
      ...(reasoningEffort !== "" ? { reasoningEffort } : {}),
      ...(typeof thinkingBudgetParsed.value === "number"
        ? { thinkingBudgetTokens: thinkingBudgetParsed.value }
        : {}),
    };
    workspaceStorage.writeDefaultThinkingPrefs(nextPrefs);
    setDefaultThinkingPrefs(nextPrefs);
    if (
      nextPrefs.reasoningEffort === undefined &&
      nextPrefs.thinkingBudgetTokens === undefined
    ) {
      toast.success("已恢复新对话默认思考设置");
    } else {
      toast.success("已设为新对话默认思考设置");
    }
  };

  const handleClearDefaultThinkingPrefs = () => {
    workspaceStorage.writeDefaultThinkingPrefs({});
    setDefaultThinkingPrefs({});
    toast.success("已清除新对话默认思考设置");
  };

  const renderNumericField = (spec: NumericFieldSpec) => {
    const draft = numericDrafts[spec.key];
    const parsed = parsedNumeric[spec.key];
    const inputId = `context-param-${spec.key}`;
    const isOverridden = draft.trim().length > 0;
    const showError = !parsed.valid && draft.trim().length > 0;

    return (
      <div key={spec.key} className="space-y-1.5">
        <div className="flex items-center justify-between gap-2">
          <label
            htmlFor={inputId}
            className="text-oa-ctl font-medium text-[var(--oa-ink-2)]"
          >
            {spec.label}
          </label>
          {isOverridden ? (
            <button
              type="button"
              onClick={() => {
                setNumericDrafts((prev) => ({
                  ...prev,
                  [spec.key]: "",
                }));
              }}
              className="text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:text-[var(--oa-ink-1)]"
              aria-label={`清除${spec.label}覆盖`}
            >
              恢复默认
            </button>
          ) : (
            <span className="text-oa-micro text-[var(--oa-ink-3)]">默认</span>
          )}
        </div>
        <OaInput
          id={inputId}
          data-testid={`param-input-${spec.key}`}
          type="text"
          inputMode={spec.integer ? "numeric" : "decimal"}
          value={draft}
          placeholder={spec.placeholder}
          aria-invalid={showError || undefined}
          onChange={(e) => {
            const val = e.target.value;
            setNumericDrafts((prev) => ({
              ...prev,
              [spec.key]: val,
            }));
          }}
          onBlur={() => {
            if (
              parsed.valid &&
              parsed.value !== null &&
              parsed.value !== undefined
            ) {
              const normalized = String(parsed.value);
              if (normalized !== draft) {
                setNumericDrafts((prev) => ({
                  ...prev,
                  [spec.key]: normalized,
                }));
              }
            }
          }}
          className="font-mono tabular-nums"
        />
        <p
          className={`text-oa-micro ${
            showError ? "text-[var(--oa-warn)]" : "text-[var(--oa-ink-3)]"
          }`}
        >
          {showError
            ? parsed.halfInput
              ? "请继续输入完整数字，或清空以恢复默认"
              : `请输入 ${String(spec.min)} – ${String(spec.max)} 之间的有效数字`
            : spec.hint}
        </p>
      </div>
    );
  };

  return (
    <section
      aria-labelledby="context-params-heading"
      data-testid="context-sampling-section"
      className="space-y-5"
    >
      <div
        data-testid="context-profile-readonly"
        className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] px-4 py-2.5 text-oa-meta"
      >
        <div className="flex items-center gap-2">
          <span className="text-[var(--oa-ink-3)]">对话预设</span>
          <OaBadge tone={isGeneral ? "neutral" : "gold"}>
            {getAssistantProfileLabel(assistantProfile)}
          </OaBadge>
        </div>
        <span className="text-oa-micro text-[var(--oa-ink-3)]">
          创建时固定，不支持在对话中途切换预设
        </span>
      </div>

      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h2
              id="context-params-heading"
              className="text-oa-lead font-medium text-[var(--oa-ink-1)]"
            >
              单会话采样参数覆盖
            </h2>
            {isStreaming ? (
              <OaBadge tone="cyan">正在生成 · 结束后可保存</OaBadge>
            ) : null}
          </div>
          <p className="text-oa-meta text-[var(--oa-ink-3)]">
            仅作用于当前对话；清空任意数字或选项将清除已保存的覆盖并恢复全局默认。
          </p>
        </div>

        {hasAnyOverride ? (
          <OaButton
            variant="ghost"
            size="sm"
            onClick={handleClearAllOverrides}
            data-testid="context-clear-overrides"
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            <span>全部恢复默认</span>
          </OaButton>
        ) : null}
      </div>

      <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2 lg:grid-cols-3">
        {GENERAL_NUMERIC_FIELD_SPECS.map(renderNumericField)}
      </div>

      <div className="space-y-3 border-t border-[var(--oa-line-soft)] pt-4">
        <div className="grid grid-cols-1 gap-x-5 gap-y-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <label
              htmlFor="context-param-reasoningEffort"
              className="block text-oa-ctl font-medium text-[var(--oa-ink-2)]"
            >
              推理深度
            </label>
            <OaSelect
              id="context-param-reasoningEffort"
              testId="param-select-reasoningEffort"
              ariaLabel="推理深度"
              value={reasoningEffort}
              options={REASONING_EFFORT_SELECT_OPTIONS}
              onValueChange={(nextVal) => {
                setReasoningEffort(nextVal as "" | ReasoningEffort);
              }}
            />
            <p className="text-oa-micro text-[var(--oa-ink-3)]">
              适用于支持思考链深度的模型端点；如响应偏慢可设为「低」或「关闭」。
            </p>
          </div>

          {renderNumericField(THINKING_BUDGET_FIELD_SPEC)}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 text-oa-micro text-[var(--oa-ink-3)]">
          <span className="tabular-nums">
            新对话默认：{formatDefaultThinkingSummary(defaultThinkingPrefs)}
          </span>
          <div className="flex items-center gap-2">
            {hasSavedDefaultThinking ? (
              <button
                type="button"
                data-testid="clear-default-thinking-prefs"
                onClick={handleClearDefaultThinkingPrefs}
                className="text-oa-micro text-[var(--oa-ink-3)] transition-colors duration-[120ms] hover:text-[var(--oa-ink-1)]"
              >
                清除默认
              </button>
            ) : null}
            <ActionTooltip
              type="button"
              disabled={!thinkingBudgetParsed.valid}
              tooltip="保存当前推理深度与思考预算，供之后新建的对话自动继承"
              disabledReason="请先修正无效的思考预算"
              data-testid="save-default-thinking-prefs"
              onClick={handleSaveDefaultThinkingPrefs}
              className="inline-flex shrink-0 items-center rounded-[var(--oa-r-ctl)] px-2.5 py-1 text-oa-micro text-[var(--oa-ink-2)] transition-[background-color,color] duration-[120ms] ease-[var(--motion-ease-default)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)] disabled:cursor-not-allowed disabled:opacity-45"
            >
              <span>设为新对话默认</span>
            </ActionTooltip>
          </div>
        </div>

        {thinkingOverhead?.isSustainedHigh &&
        thinkingOverhead.ratio !== null ? (
          <div
            data-testid="thinking-overhead-hint"
            className="border-l-[1.5px] border-[var(--oa-gold-line)] bg-[var(--oa-fill-soft)] px-3.5 py-2 text-oa-meta text-[var(--oa-ink-2)]"
          >
            近期{" "}
            <span className="font-mono tabular-nums text-[var(--oa-gold)]">
              {String(thinkingOverhead.sampledTurns)}
            </span>{" "}
            轮回复的
            {thinkingOverhead.tier === "exact"
              ? "思考消耗为正文的 "
              : "思考长度约为正文的 "}
            <span className="font-mono tabular-nums text-[var(--oa-gold)]">
              {thinkingOverhead.tier === "estimated_hidden" ? "~" : ""}
              {thinkingOverhead.ratio.toFixed(1)}×
            </span>
            ，如响应偏慢，可调低推理深度或设置思考预算上限。
          </div>
        ) : null}
      </div>

      {!isGeneral ? (
        <>
          <div className="space-y-1.5">
            <label
              htmlFor="context-param-toolRetrievalArm"
              className="block text-oa-ctl font-medium text-[var(--oa-ink-2)]"
            >
              {TOOL_RETRIEVAL_ARM_TITLE}
            </label>
            <OaSelect
              id="context-param-toolRetrievalArm"
              testId="param-select-toolRetrievalArm"
              ariaLabel={TOOL_RETRIEVAL_ARM_TITLE}
              value={toolRetrievalArm}
              options={TOOL_RETRIEVAL_ARM_OPTIONS}
              onValueChange={(nextVal) => {
                setToolRetrievalArm(nextVal as "" | ToolRetrievalArm);
              }}
            />
            <p className="text-oa-micro text-[var(--oa-ink-3)]">
              {TOOL_RETRIEVAL_ARM_HINT}
            </p>
          </div>

          {toolRetrievalArm !== "" && toolRetrievalArm !== "st_keyword" ? (
            <div className="flex items-center justify-between gap-4 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] px-4 py-3">
              <div className="space-y-0.5">
                <span className="block text-oa-body font-medium text-[var(--oa-ink-1)]">
                  {TOOL_INCLUDE_ST_KEYWORDS_TITLE}
                </span>
                <span className="block text-oa-meta text-[var(--oa-ink-3)]">
                  {TOOL_INCLUDE_ST_KEYWORDS_HINT}
                </span>
              </div>
              <OaSwitch
                testId="param-switch-toolIncludeStKeywords"
                checked={toolIncludeStKeywords}
                onCheckedChange={setToolIncludeStKeywords}
                ariaLabel={TOOL_INCLUDE_ST_KEYWORDS_TITLE}
              />
            </div>
          ) : null}
        </>
      ) : null}

      <div className="flex items-center justify-between gap-4 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] px-4 py-3">
        <div className="space-y-0.5">
          <span className="block text-oa-body font-medium text-[var(--oa-ink-1)]">
            {isGeneral
              ? "本会话记忆提取与召回"
              : MEMORY_EXTRACTION_SWITCH_TITLE}
          </span>
          <span className="block text-oa-meta text-[var(--oa-ink-3)]">
            {isGeneral
              ? "通用助手默认关闭。开启后仅在当前对话内提取与召回记忆，不会与其他通用对话共享；关闭不会删除已保存的条目。"
              : MEMORY_EXTRACTION_SWITCH_HINT}
          </span>
        </div>
        <OaSwitch
          testId="param-switch-memoryExtraction"
          checked={memoryExtractionEnabled}
          onCheckedChange={setMemoryExtractionEnabled}
          ariaLabel={
            isGeneral
              ? "本会话记忆提取与召回"
              : MEMORY_EXTRACTION_SWITCH_TITLE
          }
        />
      </div>

      {isRp ? (
        <>
          <div className="flex items-center justify-between gap-4 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] px-4 py-3">
            <div className="space-y-0.5">
              <span className="block text-oa-body font-medium text-[var(--oa-ink-1)]">
                防抢戏边界
              </span>
              <span className="block text-oa-meta text-[var(--oa-ink-3)]">
                提醒角色不要代写你的台词、动作或内心独白。
              </span>
            </div>
            <OaSwitch
              checked={antiGodmodding}
              onCheckedChange={setAntiGodmodding}
              ariaLabel="防抢戏边界"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="context-param-directorsNote"
                className="text-oa-ctl font-medium text-[var(--oa-ink-2)]"
              >
                常驻导演备注
              </label>
              <span
                className={`font-mono text-oa-micro tabular-nums ${
                  directorsNoteTooLong
                    ? "text-[var(--oa-danger)]"
                    : "text-[var(--oa-ink-3)]"
                }`}
              >
                {formatInteger(directorsNote.length)} / 2,000
              </span>
            </div>
            <OaTextarea
              id="context-param-directorsNote"
              data-testid="param-textarea-directorsNote"
              rows={3}
              maxLength={2000}
              value={directorsNote}
              onChange={(e) => {
                setDirectorsNote(e.target.value);
              }}
              placeholder="为本段对话附加长期有效的叙事基调、节奏或氛围提示（留空则不注入）…"
            />
          </div>
        </>
      ) : null}

      <DirtySaveBar
        isDirty={isDirty}
        isSaving={isSaving}
        canSave={canSave}
        saveDisabledReason={saveDisabledReason}
        onDiscard={handleDiscard}
        onSave={async () => {
          await handleSave();
        }}
        conflictMessage={conflictMessage}
        onReloadLatest={onRequestHardReload}
        onKeepLocalDraft={keepDraft}
      />
    </section>
  );
}
