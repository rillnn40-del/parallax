import type {
  CharacterDto,
  SessionDetailDto,
  SessionSummaryDto,
} from "@parallax/shared";
import {
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import {
  type WorkspaceSearch,
  buildWorkspaceSearch,
  getParentViewSearch,
  isSameWorkspaceSearch,
} from "../navigation.ts";
import { isEditableTarget, isImeConfirmBlocked } from "../shared/useImeGuard.ts";

export interface DirtyGuardHandler {
  readonly isDirty: () => boolean;
  readonly isSaving?: () => boolean;
  readonly save: (options?: { readonly leaveAfter?: boolean }) => Promise<boolean>;
  readonly discard: () => void;
  readonly label?: string;
}

export interface UseWorkspaceDirtyGuardOptions {
  readonly search: WorkspaceSearch;
  readonly dirtyGuardOverride?: DirtyGuardHandler | null;
  readonly commitNavigate: (next: WorkspaceSearch, replace?: boolean) => void;
  readonly setMobileRailOpen: (open: boolean) => void;
  readonly pendingFlashNodeRef: MutableRefObject<string | null>;
}

type CreateCharacterSessionFn = (args: {
  readonly characterId: string;
  readonly greetingIndex?: number;
}) => Promise<SessionDetailDto | null>;

/**
 * Owns the active edit-form dirty guard registration, three-way leave dialog state,
 * character-edit "start chat" dirty interception, and delete-session confirmation state.
 */
export function useWorkspaceDirtyGuard({
  search,
  dirtyGuardOverride = null,
  commitNavigate,
  setMobileRailOpen,
  pendingFlashNodeRef,
}: UseWorkspaceDirtyGuardOptions) {
  const [pendingDeleteSession, setPendingDeleteSession] =
    useState<SessionSummaryDto | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [pendingLeave, setPendingLeave] = useState<{
    target: WorkspaceSearch;
    replace: boolean;
  } | null>(null);
  const setPendingLeaveTarget = useCallback((target: WorkspaceSearch | null, replace = false) => {
    setPendingLeave(target ? { target, replace } : null);
  }, []);
  const [leaveBusy, setLeaveBusy] = useState(false);

  const registeredDirtyGuardRef = useRef<DirtyGuardHandler | null>(null);
  const dirtyGuardRef = useRef<DirtyGuardHandler | null>(dirtyGuardOverride);
  dirtyGuardRef.current = dirtyGuardOverride ?? registeredDirtyGuardRef.current;

  const pendingStartChatCharRef = useRef<CharacterDto | null>(null);

  const registerDirtyGuard = useCallback(
    (handler: DirtyGuardHandler | null) => {
      registeredDirtyGuardRef.current = handler;
      dirtyGuardRef.current = dirtyGuardOverride ?? handler;
    },
    [dirtyGuardOverride],
  );

  const requestNavigate = useCallback(
    (next: WorkspaceSearch, options?: { readonly replace?: boolean }) => {
      if (isSameWorkspaceSearch(search, next)) {
        setMobileRailOpen(false);
        return;
      }
      const guard = dirtyGuardRef.current;
      if (guard && guard.isDirty()) {
        setPendingLeaveTarget(next, options?.replace);
        return;
      }
      commitNavigate(next, options?.replace ?? false);
    },
    [commitNavigate, search, setMobileRailOpen, setPendingLeaveTarget],
  );

  const requestStartChatWithCharacter = useCallback(
    async (
      character: CharacterDto,
      resolvedSessionId: string | null,
      createSession: CreateCharacterSessionFn,
    ) => {
      const guard = dirtyGuardRef.current;
      if (guard && guard.isDirty()) {
        pendingStartChatCharRef.current = character;
        setPendingLeaveTarget(
          buildWorkspaceSearch({ view: "chat" }, resolvedSessionId),
        );
        return;
      }
      await createSession({
        characterId: character.id,
        greetingIndex: 0,
      });
    },
    [setPendingLeaveTarget],
  );

  const handleLeaveDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open && !leaveBusy) {
        pendingFlashNodeRef.current = null;
        pendingStartChatCharRef.current = null;
        setPendingLeaveTarget(null);
      }
    },
    [leaveBusy, pendingFlashNodeRef, setPendingLeaveTarget],
  );

  const handleLeaveDiscard = useCallback(
    (createSession: CreateCharacterSessionFn) => {
      const target = pendingLeave?.target;
      const startChar = pendingStartChatCharRef.current;
      pendingStartChatCharRef.current = null;
      dirtyGuardRef.current?.discard();
      setPendingLeaveTarget(null);
      if (startChar) {
        void createSession({
          characterId: startChar.id,
          greetingIndex: 0,
        });
        return;
      }
      if (target) {
        commitNavigate(target, pendingLeave.replace);
      }
    },
    [commitNavigate, pendingLeave, setPendingLeaveTarget],
  );

  const handleLeaveSaveAndContinue = useCallback(
    async (createSession: CreateCharacterSessionFn) => {
      const target = pendingLeave?.target;
      const startChar = pendingStartChatCharRef.current;
      const guard = dirtyGuardRef.current;
      if (!guard || !target) {
        pendingStartChatCharRef.current = null;
        setPendingLeaveTarget(null);
        return;
      }
      setLeaveBusy(true);
      let saved = false;
      try {
        saved = await guard.save({ leaveAfter: true });
      } finally {
        setLeaveBusy(false);
      }
      pendingStartChatCharRef.current = null;
      setPendingLeaveTarget(null);
      if (saved) {
        if (startChar) {
          await createSession({
            characterId: startChar.id,
            greetingIndex: 0,
          });
          return;
        }
        commitNavigate(target, pendingLeave.replace);
      }
    },
    [commitNavigate, pendingLeave, setPendingLeaveTarget],
  );

  const handleDeleteDialogOpenChange = useCallback(
    (open: boolean) => {
      if (!open && !deleteBusy) {
        setPendingDeleteSession(null);
      }
    },
    [deleteBusy],
  );

  const handleConfirmDeleteSession = useCallback(
    async (deleteSession: (sessionId: string) => Promise<boolean>) => {
      if (!pendingDeleteSession) {
        return;
      }
      setDeleteBusy(true);
      const ok = await deleteSession(pendingDeleteSession.id);
      setDeleteBusy(false);
      if (ok) {
        setPendingDeleteSession(null);
      }
    },
    [pendingDeleteSession],
  );

  return {
    dirtyGuardRef,
    registerDirtyGuard,
    requestNavigate,
    requestStartChatWithCharacter,
    pendingLeaveTarget: pendingLeave?.target ?? null,
    setPendingLeaveTarget,
    leaveBusy,
    handleLeaveDialogOpenChange,
    handleLeaveDiscard,
    handleLeaveSaveAndContinue,
    pendingDeleteSession,
    setPendingDeleteSession,
    deleteBusy,
    handleDeleteDialogOpenChange,
    handleConfirmDeleteSession,
  } as const;
}

export interface UseWorkspaceShortcutsOptions {
  readonly search: WorkspaceSearch;
  readonly dirtyGuardRef: MutableRefObject<DirtyGuardHandler | null>;
  readonly commandPaletteOpen: boolean;
  readonly setCommandPaletteOpen: Dispatch<SetStateAction<boolean>>;
  readonly mobileRailOpen: boolean;
  readonly setMobileRailOpen: (open: boolean) => void;
  readonly toggleRailCollapsed: () => void;
  readonly pendingDeleteSession: SessionSummaryDto | null;
  readonly pendingLeaveTarget: WorkspaceSearch | null;
  readonly setPendingLeaveTarget: (target: WorkspaceSearch | null) => void;
  readonly leaveBusy: boolean;
  readonly activeSessionDetail: SessionDetailDto | undefined;
  readonly isSessionStreaming: (sessionId: string | null | undefined) => boolean;
  readonly selectBranch: (sessionId: string, nodeId: string) => Promise<boolean>;
}

/**
 * Global workspace keyboard shortcuts strictly respecting IME composition,
 * `defaultPrevented`, open modal dialogs, and editable focus.
 */
export function useWorkspaceShortcuts({
  search,
  dirtyGuardRef,
  commandPaletteOpen,
  setCommandPaletteOpen,
  mobileRailOpen,
  setMobileRailOpen,
  toggleRailCollapsed,
  pendingDeleteSession,
  pendingLeaveTarget,
  setPendingLeaveTarget,
  leaveBusy,
  activeSessionDetail,
  isSessionStreaming,
  selectBranch,
}: UseWorkspaceShortcutsOptions): void {
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || isImeConfirmBlocked(event)) {
        return;
      }
      const mod = event.ctrlKey || event.metaKey;
      const keyLower = event.key.toLowerCase();

      // Non-modal tool popovers also have role="dialog". Keep navigation
      // available there, while leaving editing and arrow keys to the popover.
      const navigating = mod && (keyLower === "k" || keyLower === "b");
      const dialogSelector = navigating
        ? '[role="alertdialog"], [role="dialog"]:not([aria-modal="false"])'
        : '[role="alertdialog"], [role="dialog"]';
      if (
        commandPaletteOpen ||
        pendingDeleteSession !== null ||
        pendingLeaveTarget !== null ||
        document.querySelector(dialogSelector) !== null
      ) {
        return;
      }

      if (mod && keyLower === "k") {
        event.preventDefault();
        setCommandPaletteOpen(true);
        return;
      }

      if (mod && keyLower === "b") {
        event.preventDefault();
        toggleRailCollapsed();
        return;
      }

      if (mod && keyLower === "s") {
        if (event.repeat || leaveBusy) {
          event.preventDefault();
          return;
        }
        const guard = dirtyGuardRef.current;
        if (guard && guard.isDirty() && !guard.isSaving?.()) {
          event.preventDefault();
          void guard.save({ leaveAfter: false });
        }
        return;
      }

      if (event.key === "Escape") {
        if (mobileRailOpen) {
          event.preventDefault();
          setMobileRailOpen(false);
          return;
        }
        const guard = dirtyGuardRef.current;
        if (guard && guard.isDirty()) {
          event.preventDefault();
          setPendingLeaveTarget(getParentViewSearch(search));
        }
        return;
      }

      if (
        search.view === "chat" &&
        !mod &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight") &&
        !isEditableTarget(event.target)
      ) {
        const detail = activeSessionDetail;
        if (!detail || isSessionStreaming(detail.session.id)) {
          return;
        }
        const lastAssistant = [...detail.ancestry]
          .reverse()
          .find((n) => n.role === "assistant" && n.siblingCount > 1);
        if (!lastAssistant) {
          return;
        }
        const delta = event.key === "ArrowLeft" ? -1 : 1;
        const nextIdx =
          (lastAssistant.siblingIndex + delta + lastAssistant.siblingCount) %
          lastAssistant.siblingCount;
        const targetId = lastAssistant.siblingIds[nextIdx];
        if (targetId && targetId !== lastAssistant.id) {
          event.preventDefault();
          void selectBranch(detail.session.id, targetId);
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    activeSessionDetail,
    commandPaletteOpen,
    dirtyGuardRef,
    isSessionStreaming,
    leaveBusy,
    mobileRailOpen,
    pendingDeleteSession,
    pendingLeaveTarget,
    search,
    selectBranch,
    setCommandPaletteOpen,
    setMobileRailOpen,
    setPendingLeaveTarget,
    toggleRailCollapsed,
  ]);
}
