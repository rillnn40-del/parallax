import type { SkillSource, SkillSummaryDto } from "@parallax/shared";
import {
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  FileText,
  FolderPlus,
  Lock,
  Plus,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import {
  DelayedSkeleton,
  OaBadge,
  OaButton,
  OaSwitch,
  StageHeader,
} from "../shared/Primitives.tsx";
import { useImeDebouncedSearch, useImeGuard } from "../shared/useImeGuard.ts";
import { useSkillActions, useSkillDetail, useSkillsList } from "./useSkills.ts";

type SkillSourceFilter = "all" | SkillSource;

const SOURCE_FILTER_OPTIONS: ReadonlyArray<{
  readonly value: SkillSourceFilter;
  readonly label: string;
}> = [
  { value: "all", label: "全部" },
  { value: "builtin", label: "内置" },
  { value: "local", label: "本地" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${String(bytes)} B`;
  }
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function SkillsView() {
  const listQuery = useSkillsList();
  const actions = useSkillActions();
  const search = useImeDebouncedSearch("", 120);
  const dirIme = useImeGuard();
  const [sourceFilter, setSourceFilter] = useState<SkillSourceFilter>("all");
  const [previewSkillId, setPreviewSkillId] = useState<string | null>(null);
  const [previewRefPath, setPreviewRefPath] = useState<string>("SKILL.md");
  const [dirsOpen, setDirsOpen] = useState(false);
  const [newExtraDir, setNewExtraDir] = useState("");

  const data = listQuery.data;
  const skills = data?.skills ?? [];
  const issues = data?.issues ?? [];

  const previewSkill: SkillSummaryDto | null = useMemo(
    () => skills.find((s) => s.id === previewSkillId) ?? null,
    [previewSkillId, skills],
  );

  useEffect(() => {
    if (previewSkillId && data && !skills.some((s) => s.id === previewSkillId)) {
      setPreviewSkillId(null);
      setPreviewRefPath("SKILL.md");
    }
  }, [data, previewSkillId, skills]);

  const detailQuery = useSkillDetail(
    previewSkillId,
    previewRefPath === "SKILL.md" ? undefined : previewRefPath,
    { enabled: Boolean(previewSkillId) },
  );

  const normalizedQuery = search.debouncedValue.trim().toLowerCase();
  const filteredSkills = useMemo(() => {
    return skills.filter((skill) => {
      if (sourceFilter !== "all" && skill.source !== sourceFilter) {
        return false;
      }
      if (normalizedQuery.length === 0) {
        return true;
      }
      return (
        skill.title.toLowerCase().includes(normalizedQuery) ||
        skill.name.toLowerCase().includes(normalizedQuery) ||
        skill.description.toLowerCase().includes(normalizedQuery) ||
        skill.tags.some((t) => t.toLowerCase().includes(normalizedQuery))
      );
    });
  }, [normalizedQuery, skills, sourceFilter]);

  const handleOpenPreview = (skill: SkillSummaryDto) => {
    setPreviewSkillId(skill.id);
    setPreviewRefPath("SKILL.md");
  };

  const handleAddExtraDir = async () => {
    const trimmed = newExtraDir.trim();
    if (!trimmed || !data) {
      return;
    }
    try {
      await actions.saveSettings({
        extraDirs: [...data.extraDirs, trimmed],
        expectedVersion: data.version,
      });
      setNewExtraDir("");
    } catch {
      // Handled via toast / 412 conflict state
    }
  };

  const handleRemoveExtraDir = async (targetDir: string) => {
    if (!data) {
      return;
    }
    try {
      await actions.saveSettings({
        extraDirs: data.extraDirs.filter((d) => d !== targetDir),
        expectedVersion: data.version,
      });
    } catch {
      // Handled via toast / 412 conflict state
    }
  };

  // Read-only full-stage preview mode
  if (previewSkill) {
    const fileTabs = [
      "SKILL.md",
      ...previewSkill.references.map((r) => r.path),
    ];
    return (
      <div
        data-testid="skills-preview-view"
        className="oa-stage-enter flex min-h-0 flex-1 flex-col overflow-hidden"
      >
        <StageHeader
          left={
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                data-testid="skills-preview-back-btn"
                onClick={() => {
                  setPreviewSkillId(null);
                  setPreviewRefPath("SKILL.md");
                }}
                className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-[var(--oa-r-ctl)] px-2 text-oa-meta text-[var(--oa-ink-2)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                <span>返回</span>
              </button>
              <div className="min-w-0">
                <h1 className="truncate text-oa-title font-medium text-[var(--oa-ink-1)]">
                  {previewSkill.title}
                </h1>
              </div>
            </div>
          }
          right={
            <div className="flex items-center gap-2">
              <OaBadge tone={previewSkill.source === "builtin" ? "gold" : "neutral"}>
                {previewSkill.source === "builtin" ? "内置" : "本地"}
              </OaBadge>
              <OaSwitch
                checked={previewSkill.globalEnabled}
                disabled={actions.busySkillIds.has(previewSkill.id)}
                ariaLabel={`全局开关：${previewSkill.title}`}
                testId={`skill-preview-toggle-${previewSkill.id}`}
                onCheckedChange={(checked) => {
                  void actions.toggleGlobal(previewSkill.id, checked);
                }}
              />
            </div>
          }
        />

        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
          <div className="oa-optical-col oa-col space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--oa-r-panel)] border border-[var(--oa-rule)] bg-[var(--oa-fill-soft)] px-4 py-2.5 text-oa-meta text-[var(--oa-ink-3)]">
              <span className="inline-flex items-center gap-1.5">
                <Lock className="size-3.5 text-[var(--oa-gold)]" aria-hidden="true" />
                <span>只读预览 · 技能正文仅作为工作流说明书，不会自动执行脚本或扩大权限</span>
              </span>
              <span className="oa-tnum">{formatBytes(previewSkill.sizeBytes)}</span>
            </div>

            {fileTabs.length > 1 ? (
              <div
                role="tablist"
                aria-label="技能文档列表"
                className="flex flex-wrap items-center gap-1.5"
              >
                {fileTabs.map((path) => {
                  const active = previewRefPath === path;
                  return (
                    <button
                      key={path}
                      type="button"
                      role="tab"
                      aria-selected={active}
                      data-testid={`skill-ref-tab-${path}`}
                      onClick={() => setPreviewRefPath(path)}
                      className={`inline-flex h-8 items-center gap-1.5 rounded-full border px-3 text-oa-meta transition-[background-color,border-color,color] duration-[140ms] ${
                        active
                          ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                          : "border-[var(--oa-line-soft)] text-[var(--oa-ink-2)] hover:border-[var(--oa-line)] hover:text-[var(--oa-ink-1)]"
                      }`}
                    >
                      <FileText className="size-3.5" aria-hidden="true" />
                      <span>{path}</span>
                    </button>
                  );
                })}
              </div>
            ) : null}

            <div
              data-testid="skill-preview-content"
              className="rounded-[var(--oa-r-panel)] border border-[var(--oa-line-soft)] bg-[var(--oa-lift)] p-5"
            >
              {detailQuery.isPending ? (
                <DelayedSkeleton className="h-48 w-full" />
              ) : detailQuery.isError ? (
                <div className="space-y-3 py-6 text-center text-oa-meta text-[var(--oa-danger)]">
                  <p>
                    {detailQuery.error instanceof Error
                      ? detailQuery.error.message
                      : "无法读取技能原文"}
                  </p>
                  <OaButton
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      void detailQuery.refetch();
                    }}
                  >
                    重试
                  </OaButton>
                </div>
              ) : (
                <>
                  {detailQuery.data?.truncated ? (
                    <div className="mb-3 rounded-[var(--oa-r-ctl)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-micro text-[var(--oa-warn)]">
                      该文档较长，预览仅展示前段内容。
                    </div>
                  ) : null}
                  <pre className="whitespace-pre-wrap break-words font-mono text-oa-ctl leading-[1.7] text-[var(--oa-ink-1)]">
                    {detailQuery.data?.content ?? ""}
                  </pre>
                </>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      data-testid="skills-view"
      className="oa-stage-enter flex min-h-0 flex-1 flex-col overflow-hidden"
    >
      <StageHeader
        left={
          <div className="min-w-0">
            <h1 className="truncate text-oa-title font-medium text-[var(--oa-ink-1)]">
              技能
            </h1>
          </div>
        }
        right={
          <div className="flex items-center gap-2">
            <OaButton
              variant="ghost"
              size="sm"
              data-testid="skills-dirs-toggle-btn"
              onClick={() => setDirsOpen((prev) => !prev)}
            >
              <FolderPlus className="size-3.5" aria-hidden="true" />
              <span>目录来源</span>
            </OaButton>
            <OaButton
              variant="secondary"
              size="sm"
              data-testid="skills-refresh-btn"
              disabled={actions.isRefreshing || listQuery.isFetching}
              onClick={() => {
                void actions.refresh();
              }}
            >
              <RefreshCw
                className={`size-3.5 ${
                  actions.isRefreshing || listQuery.isFetching ? "animate-spin" : ""
                }`}
                aria-hidden="true"
              />
              <span>刷新</span>
            </OaButton>
          </div>
        }
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-4 py-6 sm:px-8">
        <div className="oa-optical-col oa-col space-y-5">
          {/* Search + source filter row */}
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex min-w-[220px] flex-1 items-center gap-2 rounded-[var(--oa-r-ctl)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] px-3 py-1.5 transition-[border-color] duration-[140ms] focus-within:border-[var(--oa-line-hover)]">
              <Search className="size-3.5 shrink-0 text-[var(--oa-ink-3)]" aria-hidden="true" />
              <input
                type="text"
                data-testid="skills-search-input"
                value={search.inputValue}
                onChange={(e) => search.setInputValue(e.target.value)}
                {...search.ime.compositionProps}
                aria-label="搜索技能"
                placeholder="搜索技能名称、说明或标签…"
                className="min-w-0 flex-1 bg-transparent text-oa-ctl text-[var(--oa-ink-1)] placeholder:text-[var(--oa-ink-3)] focus:outline-none focus-visible:outline-none"
              />
              {search.inputValue.length > 0 ? (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => search.setImmediate("")}
                  className="text-[var(--oa-ink-3)] hover:text-[var(--oa-ink-1)]"
                >
                  <X className="size-3.5" aria-hidden="true" />
                </button>
              ) : null}
            </div>

            <div className="flex items-center gap-1" role="group" aria-label="按来源筛选">
              {SOURCE_FILTER_OPTIONS.map((opt) => {
                const active = sourceFilter === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    aria-pressed={active}
                    data-testid={`skills-filter-${opt.value}`}
                    onClick={() => setSourceFilter(opt.value)}
                    className={`inline-flex h-8 items-center rounded-full border px-3 text-oa-meta transition-[background-color,border-color,color] duration-[140ms] ${
                      active
                        ? "border-[var(--oa-gold-line)] bg-[var(--oa-gold-soft)] text-[var(--oa-gold)]"
                        : "border-[var(--oa-line-soft)] text-[var(--oa-ink-2)] hover:border-[var(--oa-line)] hover:text-[var(--oa-ink-1)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Optional extra local directories panel */}
          {dirsOpen && data ? (
            <div
              data-testid="skills-dirs-panel"
              className="space-y-3 rounded-[var(--oa-r-panel)] border border-[var(--oa-line-soft)] bg-[var(--oa-lift)] p-4"
            >
              <div className="space-y-1">
                <div className="text-oa-ctl font-medium text-[var(--oa-ink-1)]">
                  本机技能扫描目录
                </div>
                <p className="text-oa-meta text-[var(--oa-ink-3)]">
                  默认目录：<span className="font-mono text-[var(--oa-ink-2)]">{data.defaultLocalDir}</span>
                  （每个子文件夹内放置标准 <span className="font-mono">SKILL.md</span>，新增或修改后点右上角刷新即生效）
                </p>
              </div>

              {actions.settingsConflict ? (
                <div className="flex items-center justify-between gap-2 rounded-[var(--oa-r-ctl)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-3 py-2 text-oa-meta text-[var(--oa-warn)]">
                  <span>目录配置已在别处更新，请刷新后再保存。</span>
                  <OaButton
                    variant="secondary"
                    size="sm"
                    onClick={() => {
                      void actions.refresh();
                    }}
                  >
                    重新加载
                  </OaButton>
                </div>
              ) : null}

              {data.extraDirs.length > 0 ? (
                <ul className="space-y-1.5">
                  {data.extraDirs.map((dir) => (
                    <li
                      key={dir}
                      className="flex items-center justify-between gap-2 rounded-[var(--oa-r-ctl)] bg-[var(--oa-fill-soft)] px-3 py-1.5 text-oa-meta text-[var(--oa-ink-2)]"
                    >
                      <span className="min-w-0 flex-1 truncate font-mono">{dir}</span>
                      <ActionTooltip
                        tooltip="移除此附加目录"
                        aria-label={`移除目录 ${dir}`}
                        disabled={actions.isSavingSettings}
                        onClick={() => {
                          void handleRemoveExtraDir(dir);
                        }}
                        className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--oa-r-in)] text-[var(--oa-ink-3)] hover:bg-[var(--oa-danger-soft)] hover:text-[var(--oa-danger)]"
                      >
                        <Trash2 className="size-3.5" aria-hidden="true" />
                      </ActionTooltip>
                    </li>
                  ))}
                </ul>
              ) : null}

              <div className="flex items-center gap-2">
                <input
                  type="text"
                  data-testid="skills-extra-dir-input"
                  value={newExtraDir}
                  onChange={(e) => setNewExtraDir(e.target.value)}
                  {...dirIme.compositionProps}
                  onKeyDown={(e) => {
                    if (dirIme.isConfirmBlocked(e)) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleAddExtraDir();
                    }
                  }}
                  placeholder="输入附加本机技能目录绝对路径…"
                  className="min-w-0 flex-1 rounded-[var(--oa-r-ctl)] border border-[var(--oa-line-soft)] bg-[var(--oa-fill-soft)] px-3 py-1.5 font-mono text-oa-ctl text-[var(--oa-ink-1)] placeholder:font-sans placeholder:text-[var(--oa-ink-3)] focus:border-[var(--oa-line-hover)] focus:outline-none focus-visible:outline-none"
                />
                <OaButton
                  variant="secondary"
                  size="sm"
                  data-testid="skills-add-dir-btn"
                  disabled={actions.isSavingSettings || newExtraDir.trim().length === 0}
                  onClick={() => {
                    void handleAddExtraDir();
                  }}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  <span>添加目录</span>
                </OaButton>
              </div>
            </div>
          ) : null}

          {/* Fault-isolated scan warnings */}
          {issues.length > 0 ? (
            <div
              data-testid="skills-issues-banner"
              className="space-y-1.5 rounded-[var(--oa-r-panel)] border border-[var(--oa-warn-line)] bg-[var(--oa-warn-soft)] px-4 py-3 text-oa-meta text-[var(--oa-warn)]"
            >
              <div className="flex items-center gap-1.5 font-medium">
                <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
                <span>已安全跳过 {issues.length} 个格式或路径不合规范的技能目录（不影响其余技能加载）</span>
              </div>
              <ul className="space-y-0.5 pl-5 text-oa-micro">
                {issues.map((issue, idx) => (
                  <li key={`${issue.entryName}-${String(idx)}`}>
                    <span className="font-medium">{issue.entryName}</span>：{issue.reason}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {/* Skills list */}
          {listQuery.isPending && !data ? (
            <div className="space-y-3">
              <DelayedSkeleton className="h-24 w-full" />
              <DelayedSkeleton className="h-24 w-full" />
            </div>
          ) : listQuery.isError && !data ? (
            <div className="space-y-3 rounded-[var(--oa-r-panel)] border border-[var(--oa-line-soft)] bg-[var(--oa-lift)] p-8 text-center">
              <p className="text-oa-body text-[var(--oa-danger)]">
                加载技能清单失败，请重试
              </p>
              <OaButton
                variant="secondary"
                size="sm"
                onClick={() => {
                  void listQuery.refetch();
                }}
              >
                重试
              </OaButton>
            </div>
          ) : filteredSkills.length === 0 ? (
            <div
              data-testid="skills-empty-state"
              className="rounded-[var(--oa-r-panel)] border border-[var(--oa-rule)] bg-[var(--oa-fill-soft)] px-6 py-10 text-center"
            >
              <Sparkles
                className="mx-auto mb-2.5 size-6 text-[var(--oa-ink-3)]"
                aria-hidden="true"
              />
              <p className="text-oa-body text-[var(--oa-ink-2)]">
                {normalizedQuery.length > 0 || sourceFilter !== "all"
                  ? "未找到符合条件的技能"
                  : "尚未发现本地技能"}
              </p>
              <p className="mt-1 text-oa-meta text-[var(--oa-ink-3)]">
                可将包含标准 SKILL.md 的技能文件夹放入本机数据目录的 skills 子目录后点击刷新
              </p>
            </div>
          ) : (
            <ul className="space-y-2.5">
              {filteredSkills.map((skill) => {
                const isBusy = actions.busySkillIds.has(skill.id);
                return (
                  <li
                    key={skill.id}
                    data-testid={`skill-row-${skill.id}`}
                    className="flex flex-col gap-3 rounded-[var(--oa-r-panel)] border border-[var(--oa-line-soft)] bg-[var(--oa-lift)] px-4 py-3.5 transition-[border-color] duration-[140ms] hover:border-[var(--oa-line)] sm:flex-row sm:items-center sm:justify-between"
                  >
                    <div className="min-w-0 flex-1 space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-oa-body font-medium text-[var(--oa-ink-1)]">
                          {skill.title}
                        </span>
                        <OaBadge tone={skill.source === "builtin" ? "gold" : "neutral"}>
                          {skill.source === "builtin" ? "内置" : "本地"}
                        </OaBadge>
                        {skill.readOnly ? (
                          <span className="inline-flex items-center gap-1 text-oa-micro text-[var(--oa-ink-3)]">
                            <Lock className="size-3" aria-hidden="true" />
                            <span>只读</span>
                          </span>
                        ) : null}
                        {skill.referenceCount > 0 ? (
                          <span className="text-oa-micro text-[var(--oa-ink-3)]">
                            含 {skill.referenceCount} 篇参考文档
                          </span>
                        ) : null}
                      </div>
                      <p className="text-oa-meta leading-relaxed text-[var(--oa-ink-2)]">
                        {skill.description}
                      </p>
                      <div className="flex flex-wrap items-center gap-2 text-oa-micro text-[var(--oa-ink-3)]">
                        <span>来源：{skill.sourceLabel}</span>
                        {skill.tags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded-full bg-[var(--oa-fill-soft)] px-2 py-0.5 text-[var(--oa-ink-3)]"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    </div>

                    <div className="flex shrink-0 items-center gap-3">
                      <OaButton
                        variant="ghost"
                        size="sm"
                        data-testid={`skill-preview-btn-${skill.id}`}
                        onClick={() => handleOpenPreview(skill)}
                      >
                        <BookOpen className="size-3.5" aria-hidden="true" />
                        <span>预览原文</span>
                      </OaButton>
                      <OaSwitch
                        checked={skill.globalEnabled}
                        disabled={isBusy}
                        testId={`skill-toggle-${skill.id}`}
                        ariaLabel={`全局启用：${skill.title}`}
                        onCheckedChange={(checked) => {
                          void actions.toggleGlobal(skill.id, checked);
                        }}
                      />
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
