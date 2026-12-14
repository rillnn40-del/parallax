import {
  type AssistantProfile,
  type CharacterDto,
  type UserPersonaDto,
  expandNameMacros,
} from "@parallax/shared";
import {
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Bot,
  Check,
  Cpu,
  MessageSquare,
  Users,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CreateSessionArgs } from "../hooks/useSessionActions.ts";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import {
  ASSISTANT_PROFILE_META,
  ASSISTANT_PROFILE_OPTIONS,
} from "../shared/assistantProfile.ts";
import { CassiniArcs } from "../shared/Motifs.tsx";
import {
  OaButton,
  OaInput,
  OaSelect,
  StageHeader,
} from "../shared/Primitives.tsx";
import {
  ScopedSearchInput,
  type SearchScope,
  matchesCharacterQuery,
} from "../shared/ScopedSearchInput.tsx";
import { useImeDebouncedSearch } from "../shared/useImeGuard.ts";

const PICKER_SEARCH_PLACEHOLDERS: Readonly<Record<SearchScope, string>> = {
  all: "搜索角色名或内容…",
  title: "仅搜角色名…",
  content: "仅搜设定内容…",
};

const PROFILE_ICONS: Readonly<Record<AssistantProfile, typeof BookOpen>> = {
  rp: BookOpen,
  character_assistant: Bot,
  general: MessageSquare,
};

export interface EmptyChatStageProps {
  readonly mode: "cold-start" | "new-chat";
  readonly characters: readonly CharacterDto[];
  readonly personas: readonly UserPersonaDto[];
  readonly hasConnectedProvider: boolean;
  readonly preselectedCharacterId?: string;
  readonly initialProfile?: AssistantProfile | null;
  readonly hasExistingGeneralSession?: boolean;
  readonly onCreateSession: (args: CreateSessionArgs) => Promise<void>;
  readonly onOpenProviders: () => void;
  readonly onOpenCharacters: () => void;
  readonly onCancelNewChat?: () => void;
}

export function EmptyChatStage({
  mode,
  characters,
  personas,
  hasConnectedProvider,
  preselectedCharacterId,
  initialProfile = null,
  hasExistingGeneralSession = false,
  onCreateSession,
  onOpenProviders,
  onOpenCharacters,
  onCancelNewChat,
}: EmptyChatStageProps) {
  const defaultPersona = useMemo(
    () => personas.find((p) => p.isDefault) ?? personas[0] ?? null,
    [personas],
  );

  const [pickedProfile, setPickedProfile] = useState<AssistantProfile | null>(
    () => initialProfile ?? null,
  );
  const [step, setStep] = useState<"pick-mode" | "configure">(() =>
    preselectedCharacterId || initialProfile ? "configure" : "pick-mode",
  );
  const selectedProfile: AssistantProfile = pickedProfile ?? "rp";
  const [selectedCharId, setSelectedCharId] = useState<string>(
    () => preselectedCharacterId ?? characters[0]?.id ?? "",
  );
  const [selectedPersonaId, setSelectedPersonaId] = useState<string>("");
  const [customTitle, setCustomTitle] = useState<string>("");
  const [charSearchScope, setCharSearchScope] = useState<SearchScope>("all");
  const charSearch = useImeDebouncedSearch("", 0);
  const [greetingIndex, setGreetingIndex] = useState(0);
  const [creating, setCreating] = useState(false);
  const creatingRef = useRef(false);

  useEffect(() => {
    if (preselectedCharacterId) {
      setSelectedCharId(preselectedCharacterId);
      setGreetingIndex(0);
      if (initialProfile) {
        setPickedProfile(initialProfile);
      }
      setStep("configure");
    } else if (initialProfile) {
      setPickedProfile(initialProfile);
      setStep("configure");
    }
  }, [initialProfile, preselectedCharacterId]);

  const visibleCharacters = useMemo(() => {
    const q = charSearch.debouncedValue.trim().toLowerCase();
    if (q.length === 0) {
      return characters;
    }
    return characters.filter((ch) =>
      matchesCharacterQuery(ch, q, charSearchScope),
    );
  }, [charSearch.debouncedValue, charSearchScope, characters]);

  const effectiveChar = useMemo(() => {
    const matched = characters.find((c) => c.id === selectedCharId);
    return matched ?? characters[0] ?? null;
  }, [characters, selectedCharId]);

  const activePersonaName = useMemo(() => {
    if (selectedPersonaId) {
      return (
        personas.find((p) => p.id === selectedPersonaId)?.name ??
        defaultPersona?.name ??
        "你"
      );
    }
    return defaultPersona?.name ?? "你";
  }, [defaultPersona?.name, personas, selectedPersonaId]);

  const greetings = useMemo(() => {
    if (!effectiveChar) {
      return [];
    }
    return [effectiveChar.firstMes, ...effectiveChar.alternateGreetings]
      .map((text, idx) => ({ index: idx, text }))
      .filter((item) => item.text.trim().length > 0);
  }, [effectiveChar]);

  const activeGreeting =
    greetings.find((g) => g.index === greetingIndex) ?? greetings[0] ?? null;

  if (mode === "cold-start") {
    const hasChars = characters.length > 0;
    return (
      <div
        data-testid="cold-start-stage"
        className="oa-stage-enter flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <StageHeader
          left={
            <span className="text-oa-ctl text-[var(--oa-ink-3)]">
              开始使用
            </span>
          }
        />

        <div className="relative flex flex-1 flex-col items-center justify-center overflow-y-auto px-6 pb-16">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <CassiniArcs />
          </div>

          <div className="relative z-[var(--oa-z-base)] w-full max-w-lg text-center">
            <h1 className="text-[24px] font-semibold text-[var(--oa-ink-1)]">
              校准观测仪，开启第一段对话
            </h1>
            <p className="mt-2.5 text-oa-body leading-relaxed text-[var(--oa-ink-3)]">
              连接模型端点后即可直接开始通用对话，或导入角色卡进入沉浸式演绎与角色助手。
            </p>

            <div className="mt-8 space-y-3 text-left">
              <button
                type="button"
                data-testid="cold-start-providers-btn"
                onClick={onOpenProviders}
                className="flex w-full items-center gap-3.5 rounded-[var(--oa-r-card)] border border-[var(--oa-line)] bg-[var(--oa-fill-soft)] px-4 py-3.5 text-left transition-[background-color,border-color] duration-[140ms] hover:border-[var(--oa-gold-line)] hover:bg-[var(--oa-fill)]"
              >
                <span
                  className={`inline-flex size-8 shrink-0 items-center justify-center rounded-full text-oa-micro font-medium ${
                    hasConnectedProvider
                      ? "bg-[var(--oa-ok-soft)] text-[var(--oa-ok)]"
                      : "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                  }`}
                >
                  {hasConnectedProvider ? (
                    <Check className="size-4" aria-hidden="true" />
                  ) : (
                    "1"
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-oa-body font-medium text-[var(--oa-ink-1)]">
                    <Cpu
                      className="size-4 text-[var(--oa-ink-3)]"
                      aria-hidden="true"
                    />
                    <span>连接模型端点</span>
                  </div>
                  <p className="mt-0.5 text-oa-meta text-[var(--oa-ink-3)]">
                    {hasConnectedProvider
                      ? "已配置可用模型连接"
                      : "配置云端或本地推理地址并绑定主对话槽位"}
                  </p>
                </div>
                <ArrowRight
                  className="size-4 shrink-0 text-[var(--oa-ink-3)]"
                  aria-hidden="true"
                />
              </button>

              <button
                type="button"
                data-testid="cold-start-characters-btn"
                onClick={onOpenCharacters}
                className="flex w-full items-center gap-3.5 rounded-[var(--oa-r-card)] border border-[var(--oa-line)] bg-[var(--oa-fill-soft)] px-4 py-3.5 text-left transition-[background-color,border-color] duration-[140ms] hover:border-[var(--oa-gold-line)] hover:bg-[var(--oa-fill)]"
              >
                <span
                  className={`inline-flex size-8 shrink-0 items-center justify-center rounded-full text-oa-micro font-medium ${
                    hasChars
                      ? "bg-[var(--oa-ok-soft)] text-[var(--oa-ok)]"
                      : "bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                  }`}
                >
                  {hasChars ? (
                    <Check className="size-4" aria-hidden="true" />
                  ) : (
                    "2"
                  )}
                </span>
                <div className="min-w-0 flex-1">
                  <div className="flex items-center gap-2 text-oa-body font-medium text-[var(--oa-ink-1)]">
                    <Users
                      className="size-4 text-[var(--oa-ink-3)]"
                      aria-hidden="true"
                    />
                    <span>导入或新建角色卡（可选）</span>
                  </div>
                  <p className="mt-0.5 text-oa-meta text-[var(--oa-ink-3)]">
                    {hasChars
                      ? `已有 ${String(characters.length)} 位角色卡`
                      : "用于沉浸式 RP 与角色助手；通用对话无需角色卡"}
                  </p>
                </div>
                <ArrowRight
                  className="size-4 shrink-0 text-[var(--oa-ink-3)]"
                  aria-hidden="true"
                />
              </button>
            </div>

            <div className="mt-6 flex justify-center">
              {hasConnectedProvider ? (
                <OaButton
                  variant="primary"
                  data-testid="cold-start-general-btn"
                  disabled={creating}
                  onClick={async () => {
                    if (creatingRef.current) {
                      return;
                    }
                    creatingRef.current = true;
                    setCreating(true);
                    try {
                      await onCreateSession({ assistantProfile: "general" });
                    } finally {
                      creatingRef.current = false;
                      setCreating(false);
                    }
                  }}
                >
                  <span>{creating ? "正在开启…" : "开启通用对话"}</span>
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </OaButton>
              ) : (
                <ActionTooltip
                  disabled
                  disabledReason="请先连接模型端点"
                  data-testid="cold-start-disabled-send"
                  className="inline-flex h-9 items-center rounded-full bg-[var(--oa-btn-bg)] px-5 text-oa-ctl font-medium text-[var(--oa-btn-fg)] opacity-35"
                >
                  开始对话
                </ActionTooltip>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  const isGeneral = selectedProfile === "general";
  const profileMeta = ASSISTANT_PROFILE_META[selectedProfile];
  const needsCharacter = !isGeneral;
  const canStart = isGeneral ? !creating : Boolean(effectiveChar) && !creating;

  const handleSubmit = async () => {
    if (creatingRef.current) {
      return;
    }
    if (needsCharacter && !effectiveChar) {
      return;
    }
    creatingRef.current = true;
    setCreating(true);
    try {
      const trimmedTitle = customTitle.trim();
      if (selectedProfile === "general") {
        await onCreateSession({
          assistantProfile: "general",
          ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
        });
      } else if (effectiveChar) {
        await onCreateSession({
          ...(selectedProfile === "character_assistant"
            ? { assistantProfile: "character_assistant" as const }
            : {}),
          characterId: effectiveChar.id,
          ...(selectedPersonaId ? { personaId: selectedPersonaId } : {}),
          ...(trimmedTitle.length > 0 ? { title: trimmedTitle } : {}),
          greetingIndex: activeGreeting?.index ?? 0,
        });
      }
    } finally {
      creatingRef.current = false;
      setCreating(false);
    }
  };

  return (
    <div
      data-testid="new-chat-stage"
      className="oa-stage-enter flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <StageHeader
        left={
          onCancelNewChat ? (
            <button
              type="button"
              onClick={onCancelNewChat}
              className="inline-flex items-center gap-1.5 rounded-[var(--oa-r-ctl)] px-2 py-1 text-oa-ctl text-[var(--oa-ink-2)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
            >
              <ArrowLeft className="size-4" aria-hidden="true" />
              <span>返回对话</span>
            </button>
          ) : (
            <span className="text-oa-title font-medium tracking-[-0.01em] text-[var(--oa-ink-1)]">
              新建对话
            </span>
          )
        }
      />

      <div className="relative min-h-0 flex-1 overflow-y-auto px-5 pt-6 pb-16 sm:px-8">
        <div className="pointer-events-none absolute inset-x-0 top-10 flex justify-center opacity-70">
          <CassiniArcs />
        </div>

        <div className="oa-optical-col oa-col relative z-[var(--oa-z-base)]">
          {!hasConnectedProvider ? (
            <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-[var(--oa-r-card)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-4 py-2.5 text-oa-meta text-[var(--oa-warn)]">
              <span>尚未绑定模型端点，创建对话后需先连接端点才能发送消息。</span>
              <OaButton variant="secondary" size="sm" onClick={onOpenProviders}>
                去配置模型
              </OaButton>
            </div>
          ) : null}

          {step === "pick-mode" ? (
            <div
              key="step-pick-mode"
              data-testid="new-chat-step-mode"
              className="oa-stage-enter"
            >
              <div className="mb-7">
                <h1 className="text-[22px] font-semibold text-[var(--oa-ink-1)]">
                  选择对话方式
                </h1>
                <p className="mt-1.5 text-oa-ctl text-[var(--oa-ink-3)]">
                  选择对话类型后进入配置；创建后对话方式固定，不与演绎设置混用。
                </p>
              </div>

              {/* Two-entry character preset selector (General Assistant lives permanently in the sidebar) */}
              <section aria-label="选择对话方式" className="mb-8">
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  {ASSISTANT_PROFILE_OPTIONS.filter(
                    (opt) => opt.value !== "general",
                  ).map((opt) => {
                    const Icon = PROFILE_ICONS[opt.value];
                    const selected = selectedProfile === opt.value;
                    return (
                      <button
                        key={opt.value}
                        type="button"
                        data-testid={`new-chat-profile-${opt.value}`}
                        aria-pressed={selected}
                        onClick={() => {
                          setPickedProfile(opt.value);
                          setStep("configure");
                        }}
                        className={`group flex flex-col items-start gap-2 rounded-[var(--oa-r-card)] border px-4 py-4 text-left transition-[background-color,border-color] duration-[140ms] ${
                          selected
                            ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)]"
                            : "border-[var(--oa-line-soft)] bg-[var(--oa-field)] hover:border-[var(--oa-line)] hover:bg-[var(--oa-fill)]"
                        }`}
                      >
                        <div className="flex w-full items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <Icon
                              className={`size-4 shrink-0 ${
                                selected
                                  ? "text-[var(--oa-gold)]"
                                  : "text-[var(--oa-ink-3)]"
                              }`}
                              aria-hidden="true"
                            />
                            <span
                              className={`text-oa-body font-medium ${
                                selected
                                  ? "text-[var(--oa-gold)]"
                                  : "text-[var(--oa-ink-1)]"
                              }`}
                            >
                              {opt.label}
                            </span>
                          </div>
                          <ArrowRight
                            className="size-3.5 shrink-0 text-[var(--oa-ink-3)] transition-colors duration-[140ms] group-hover:text-[var(--oa-ink-1)]"
                            aria-hidden="true"
                          />
                        </div>
                        <p className="text-oa-micro leading-relaxed text-[var(--oa-ink-3)]">
                          {opt.description}
                        </p>
                      </button>
                    );
                  })}
                </div>
              </section>
            </div>
          ) : (
            <div
              key={`step-configure-${selectedProfile}`}
              data-testid="new-chat-step-config"
              className="oa-stage-enter"
            >
              <div className="mb-4 flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  data-testid="new-chat-back-mode-btn"
                  onClick={() => setStep("pick-mode")}
                  className="inline-flex items-center gap-1.5 rounded-[var(--oa-r-ctl)] px-2 py-1 -ml-2 text-oa-meta text-[var(--oa-ink-2)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  <span>重选类型</span>
                </button>
                <span
                  aria-hidden="true"
                  className="text-oa-micro text-[var(--oa-ink-4)]"
                >
                  ·
                </span>
                <span
                  data-testid="new-chat-selected-profile-label"
                  className="text-oa-meta text-[var(--oa-ink-3)]"
                >
                  {profileMeta.label}
                </span>
              </div>

              <div className="mb-7">
                <h1 className="text-[22px] font-semibold text-[var(--oa-ink-1)]">
                  {isGeneral
                    ? "开启新的通用对话"
                    : selectedProfile === "character_assistant"
                      ? "以角色助手开始协作"
                      : "开启新的世界线"}
                </h1>
                <p className="mt-1.5 text-oa-ctl text-[var(--oa-ink-3)]">
                  {profileMeta.newChatHint}
                  {!isGeneral && defaultPersona ? "（优先沿用该角色上次人设）" : ""}
                  。
                </p>
              </div>

              {isGeneral ? (
                <section
                  aria-label="通用助手设置"
                  data-testid="new-chat-general-panel"
                  className="mb-8 space-y-5"
                >
                  <div className="max-w-md space-y-1.5">
                    <label
                      htmlFor="new-chat-title-input"
                      className="block text-oa-meta text-[var(--oa-ink-3)]"
                    >
                      对话标题（可选）
                    </label>
                    <OaInput
                      id="new-chat-title-input"
                      data-testid="new-chat-title-input"
                      value={customTitle}
                      maxLength={120}
                      placeholder="留空则默认显示为「通用助手」"
                      onChange={(e) => setCustomTitle(e.target.value)}
                    />
                  </div>

                  <div className="rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] px-4 py-3.5 text-oa-meta leading-relaxed text-[var(--oa-ink-3)]">
                    <p className="font-medium text-[var(--oa-ink-2)]">
                      通用助手默认隔离角色资产
                    </p>
                    <ul className="mt-1.5 list-disc space-y-1 pl-4">
                      <li>不继承最近角色人设、开场白、世界书或全局 RP 记忆。</li>
                      <li>
                        默认关闭长期记忆提取；如需记住本段对话背景，可在进入后打开「上下文与参数」按会话开启。
                      </li>
                      <li>
                        日期时间和外部工具默认继承全局设置，可在当前对话中单独关闭。
                      </li>
                      {hasExistingGeneralSession ? (
                        <li>
                          开启新的通用对话将替换并清除现有通用对话记录，不影响任何角色对话。
                        </li>
                      ) : null}
                    </ul>
                  </div>
                </section>
              ) : (
                <>
                  <section aria-label="选择角色" className="mb-8">
                    <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                      <h2 className="text-oa-meta text-[var(--oa-ink-3)]">
                        选择角色
                        {characters.length > 0 ? (
                          <span className="oa-tnum ml-1.5 font-mono text-oa-micro text-[var(--oa-ink-4)]">
                            {String(visibleCharacters.length)}
                            {visibleCharacters.length !== characters.length
                              ? ` / ${String(characters.length)}`
                              : ""}
                          </span>
                        ) : null}
                      </h2>
                      {characters.length > 0 ? (
                        <ScopedSearchInput
                          compact
                          value={charSearch.inputValue}
                          onValueChange={charSearch.setInputValue}
                          onClear={() => charSearch.setImmediate("")}
                          scope={charSearchScope}
                          onScopeChange={setCharSearchScope}
                          ime={charSearch.ime}
                          ariaLabel="搜索角色"
                          clearAriaLabel="清空角色搜索"
                          scopeAriaLabel="角色搜索范围"
                          placeholder={PICKER_SEARCH_PLACEHOLDERS[charSearchScope]}
                          inputTestId="new-chat-char-search"
                          scopeTestIdPrefix="new-chat-char-search-scope"
                          className="w-full sm:w-80"
                        />
                      ) : null}
                    </div>
                    {characters.length === 0 ? (
                      <div className="flex flex-wrap items-center justify-between gap-3 rounded-[var(--oa-r-panel)] bg-[var(--oa-fill-soft)] px-4 py-5 text-oa-meta text-[var(--oa-ink-3)]">
                        <span>
                          当前还没有角色卡；可先导入/新建角色卡，或返回重选「通用助手」直接对话。
                        </span>
                        <OaButton
                          variant="secondary"
                          size="sm"
                          onClick={onOpenCharacters}
                        >
                          前往角色卡
                        </OaButton>
                      </div>
                    ) : visibleCharacters.length === 0 ? (
                      <p className="py-6 text-center text-oa-meta text-[var(--oa-ink-3)]">
                        没有匹配的角色。
                      </p>
                    ) : (
                      <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                        {visibleCharacters.map((ch) => {
                          const selected = ch.id === effectiveChar?.id;
                          return (
                            <button
                              key={ch.id}
                              type="button"
                              data-testid={`new-chat-char-${ch.id}`}
                              aria-pressed={selected}
                              onClick={() => {
                                setSelectedCharId(ch.id);
                                setGreetingIndex(0);
                              }}
                              className={`flex items-center gap-3 rounded-[var(--oa-r-card)] border px-3.5 py-3.5 text-left transition-[background-color,border-color] duration-[140ms] ${
                                selected
                                  ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)]"
                                  : "border-[var(--oa-line-soft)] bg-[var(--oa-field)] hover:border-[var(--oa-line)] hover:bg-[var(--oa-fill)]"
                              }`}
                            >
                              {ch.avatarUrl ? (
                                <img
                                  src={ch.avatarUrl}
                                  alt=""
                                  aria-hidden="true"
                                  className="size-10 shrink-0 rounded-full object-cover"
                                />
                              ) : (
                                <span
                                  aria-hidden="true"
                                  className={`inline-flex size-10 shrink-0 items-center justify-center rounded-full text-oa-body font-medium ${
                                    selected
                                      ? "bg-[rgba(214,184,138,0.2)] text-[var(--oa-gold)]"
                                      : "bg-[var(--oa-fill)] text-[var(--oa-ink-1)]"
                                  }`}
                                >
                                  {ch.name.slice(0, 1)}
                                </span>
                              )}
                              <div className="min-w-0 flex-1">
                                <div className="truncate text-oa-body font-medium text-[var(--oa-ink-1)]">
                                  {ch.name}
                                </div>
                                <div className="mt-0.5 truncate text-oa-meta text-[var(--oa-ink-3)]">
                                  {ch.description.trim() || "暂无简述"}
                                </div>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </section>

                  {effectiveChar && greetings.length > 0 ? (
                    <section aria-label="选择开场白" className="mb-8">
                      <div className="mb-3 flex items-center justify-between">
                        <h2 className="text-oa-meta text-[var(--oa-ink-3)]">
                          开场白（{String(greetings.length)}）
                        </h2>
                      </div>
                      {greetings.length > 1 ? (
                        <div className="mb-3 flex flex-wrap gap-1.5">
                          {greetings.map((g, i) => (
                            <button
                              key={g.index}
                              type="button"
                              aria-pressed={activeGreeting?.index === g.index}
                              onClick={() => setGreetingIndex(g.index)}
                              className={`rounded-full border px-3 py-1 text-oa-meta transition-colors duration-[140ms] ${
                                activeGreeting?.index === g.index
                                  ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                                  : "border-[var(--oa-line)] text-[var(--oa-ink-2)] hover:border-[var(--oa-line-hover)] hover:text-[var(--oa-ink-1)]"
                              }`}
                            >
                              开场白 {String(i + 1)}
                            </button>
                          ))}
                        </div>
                      ) : null}
                      {activeGreeting ? (
                        <div className="max-h-48 overflow-y-auto border-l-2 border-[var(--oa-gold-line)] py-1 pl-4 font-serif text-oa-lead leading-[1.85] whitespace-pre-wrap text-[var(--oa-ink-2)]">
                          {expandNameMacros(
                            activeGreeting.text,
                            effectiveChar.name,
                            activePersonaName,
                          )}
                        </div>
                      ) : null}
                    </section>
                  ) : null}

                  <section
                    aria-label="可选对话设置"
                    className="mb-8 grid grid-cols-1 gap-4 sm:grid-cols-2"
                  >
                    <div className="space-y-1.5">
                      <label
                        htmlFor="new-chat-title-input"
                        className="block text-oa-meta text-[var(--oa-ink-3)]"
                      >
                        对话标题（可选）
                      </label>
                      <OaInput
                        id="new-chat-title-input"
                        data-testid="new-chat-title-input"
                        value={customTitle}
                        maxLength={120}
                        placeholder="留空则沿用角色名"
                        onChange={(e) => setCustomTitle(e.target.value)}
                      />
                    </div>
                    {personas.length > 0 ? (
                      <div className="space-y-1.5">
                        <label
                          htmlFor="new-chat-persona-select"
                          className="block text-oa-meta text-[var(--oa-ink-3)]"
                        >
                          扮演人设
                        </label>
                        <OaSelect
                          id="new-chat-persona-select"
                          testId="new-chat-persona-select"
                          ariaLabel="选择扮演人设"
                          value={selectedPersonaId}
                          options={[
                            { value: "", label: "沿用上次人设（默认）" },
                            ...personas.map((p) => ({
                              value: p.id,
                              label: p.isDefault ? `${p.name}（默认）` : p.name,
                            })),
                          ]}
                          onValueChange={setSelectedPersonaId}
                        />
                      </div>
                    ) : null}
                  </section>
                </>
              )}

              <div className="flex items-center gap-3">
                {canStart ? (
                  <OaButton
                    variant="primary"
                    data-testid="start-new-chat-btn"
                    disabled={creating}
                    onClick={() => {
                      void handleSubmit();
                    }}
                  >
                    <span>
                      {creating
                        ? "正在开启…"
                        : isGeneral
                          ? "开启通用对话"
                          : selectedProfile === "character_assistant"
                            ? "以角色助手开始"
                            : "开始对话"}
                    </span>
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </OaButton>
                ) : (
                  <ActionTooltip
                    disabled
                    disabledReason="请先导入或新建角色卡"
                    data-testid="start-new-chat-btn"
                    className="inline-flex h-9 items-center gap-1.5 rounded-full bg-[var(--oa-btn-bg)] px-5 text-oa-ctl font-medium text-[var(--oa-btn-fg)] opacity-35"
                  >
                    <span>开始对话</span>
                    <ArrowRight className="size-3.5" aria-hidden="true" />
                  </ActionTooltip>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
