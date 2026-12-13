import {
  ArrowLeft,
  Columns2,
  Compass,
  History,
  Maximize2,
  Minimize2,
  PanelRightClose,
  Plus,
  X,
} from "lucide-react";
import { ActionTooltip } from "../shared/ActionTooltip.tsx";
import { formatCleanToolTitle } from "../tools/toolPresentation.ts";
import { ResultKindIcon } from "./ResultKindIcon.tsx";
import type { WorkbenchSizeTier, WorkbenchTab } from "./workbenchState.ts";

export interface WorkbenchTabBarProps {
  readonly tabs: readonly WorkbenchTab[];
  readonly activeTabId: string;
  readonly sizeTier: WorkbenchSizeTier;
  readonly isMaximized: boolean;
  readonly isNarrowViewport: boolean;
  readonly isDocked: boolean;
  readonly railCollapsed?: boolean;
  readonly onActivateTab: (tabId: string) => void;
  readonly onCloseTab: (tabId: string) => void;
  readonly onOpenStartTab: () => void;
  readonly onToggleSplit: () => void;
  readonly onToggleMaximize: () => void;
  readonly onCloseWorkbench: () => void;
}

function renderTabIcon(tab: WorkbenchTab) {
  if (tab.kind === "start") {
    return <Compass className="size-3.5 shrink-0" aria-hidden="true" />;
  }
  if (tab.kind === "records") {
    return <History className="size-3.5 shrink-0" aria-hidden="true" />;
  }
  return <ResultKindIcon kind={tab.resultKind} />;
}

export function WorkbenchTabBar({
  tabs,
  activeTabId,
  sizeTier,
  isMaximized,
  isNarrowViewport,
  isDocked,
  railCollapsed = false,
  onActivateTab,
  onCloseTab,
  onOpenStartTab,
  onToggleSplit,
  onToggleMaximize,
  onCloseWorkbench,
}: WorkbenchTabBarProps) {
  const isSplit = sizeTier === "split";
  const reserveExpandRailSpace =
    !isNarrowViewport && isMaximized && railCollapsed;

  return (
    <header
      data-testid="workbench-tab-bar"
      className={`flex shrink-0 items-center justify-between gap-1.5 border-b border-[var(--oa-rule)] pr-3 pt-[max(16px,env(safe-area-inset-top))] pb-3 ${
        reserveExpandRailSpace
          ? "pl-[max(56px,calc(env(safe-area-inset-left)+52px))]"
          : "pl-3"
      } ${isDocked ? "bg-[var(--oa-rail)]" : "bg-[var(--oa-canvas)]"}`}
    >
      <div className="flex min-w-0 flex-1 items-center gap-1">
        {isNarrowViewport ? (
          <button
            type="button"
            data-testid="workbench-mobile-back-btn"
            onClick={onCloseWorkbench}
            className="mr-0.5 inline-flex h-7 shrink-0 items-center gap-1 rounded-[var(--oa-r-ctl)] px-2 text-oa-meta text-[var(--oa-ink-2)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
          >
            <ArrowLeft className="size-3.5" aria-hidden="true" />
            <span>返回对话</span>
          </button>
        ) : null}

        <div
          role="tablist"
          aria-label="工作台标签页"
          className="flex min-w-0 items-center gap-1 overflow-x-auto overflow-y-hidden"
        >
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                data-testid={`workbench-tab-item-${tab.id}`}
                data-active={isActive ? "true" : "false"}
                className={`group/tab relative flex h-7 shrink-0 items-center gap-1 rounded-[var(--oa-r-ctl)] pr-1 pl-2 transition-[background-color,color] duration-[140ms] ${
                  isDocked ? "max-w-[144px]" : "max-w-[200px]"
                } ${
                  isActive
                    ? "bg-[var(--oa-fill)] font-medium text-[var(--oa-ink-1)]"
                    : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill-soft)] hover:text-[var(--oa-ink-2)]"
                }`}
              >
                <button
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  data-testid={`workbench-tab-${tab.id}`}
                  onClick={() => onActivateTab(tab.id)}
                  className="flex min-w-0 items-center gap-1.5 py-1 text-left text-oa-meta focus-visible:outline-none"
                >
                  <span
                    className={
                      isActive ? "text-[var(--oa-gold)]" : "text-current"
                    }
                  >
                    {renderTabIcon(tab)}
                  </span>
                  <span className="truncate">
                    {formatCleanToolTitle(tab.title)}
                  </span>
                </button>
                <button
                  type="button"
                  aria-label={`关闭标签 ${formatCleanToolTitle(tab.title)}`}
                  data-testid={`workbench-tab-close-${tab.id}`}
                  onClick={(e) => {
                    e.stopPropagation();
                    onCloseTab(tab.id);
                  }}
                  className={`inline-flex size-5 shrink-0 items-center justify-center rounded-[var(--oa-r-in)] text-[var(--oa-ink-3)] transition-[opacity,background-color,color] duration-[140ms] hover:bg-[var(--oa-fill-strong)] hover:text-[var(--oa-ink-1)] ${
                    isActive
                      ? "opacity-75 hover:opacity-100"
                      : "opacity-0 group-hover/tab:opacity-80 focus-visible:opacity-100"
                  }`}
                >
                  <X className="size-3" aria-hidden="true" />
                </button>
              </div>
            );
          })}
        </div>

        <ActionTooltip
          tooltip="打开开始页"
          side="bottom"
          aria-label="打开开始页"
          data-testid="workbench-new-tab-btn"
          onClick={onOpenStartTab}
          className="inline-flex size-7 shrink-0 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
        >
          <Plus className="size-3.5" aria-hidden="true" />
        </ActionTooltip>
      </div>

      <div className="flex shrink-0 items-center gap-0.5 pl-0.5">
        {!isNarrowViewport ? (
          <>
            <ActionTooltip
              tooltip={isSplit ? "恢复轻翼分栏" : "宽分屏并排"}
              side="bottom"
              aria-label={isSplit ? "恢复轻翼分栏" : "宽分屏并排"}
              aria-pressed={isSplit}
              data-testid="workbench-split-btn"
              onClick={onToggleSplit}
              className={`inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] transition-[background-color,color] duration-[140ms] ${
                isSplit
                  ? "bg-[var(--oa-fill)] text-[var(--oa-gold)]"
                  : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              }`}
            >
              <Columns2 className="size-3.5" aria-hidden="true" />
            </ActionTooltip>

            <ActionTooltip
              tooltip={isMaximized ? "退出最大化" : "全舞台最大化"}
              side="bottom"
              aria-label={isMaximized ? "退出最大化" : "最大化工作台"}
              aria-pressed={isMaximized}
              data-testid="workbench-maximize-btn"
              onClick={onToggleMaximize}
              className={`inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] transition-[background-color,color] duration-[140ms] ${
                isMaximized
                  ? "bg-[var(--oa-fill)] text-[var(--oa-gold)]"
                  : "text-[var(--oa-ink-3)] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
              }`}
            >
              {isMaximized ? (
                <Minimize2 className="size-3.5" aria-hidden="true" />
              ) : (
                <Maximize2 className="size-3.5" aria-hidden="true" />
              )}
            </ActionTooltip>
          </>
        ) : null}

        <ActionTooltip
          tooltip="收起工作台"
          side="bottom"
          aria-label="收起工作台"
          data-testid="workbench-close-btn"
          onClick={onCloseWorkbench}
          className="inline-flex size-7 items-center justify-center rounded-[var(--oa-r-ctl)] text-[var(--oa-ink-3)] transition-[background-color,color] duration-[140ms] hover:bg-[var(--oa-fill)] hover:text-[var(--oa-ink-1)]"
        >
          <PanelRightClose className="size-4" aria-hidden="true" />
        </ActionTooltip>
      </div>
    </header>
  );
}
