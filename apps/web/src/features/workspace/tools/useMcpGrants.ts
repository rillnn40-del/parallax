import type {
  ApplyMcpGrantsInput,
  McpToolDefinition,
  ToolPolicyResponse,
} from "@parallax/shared";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useRef, useState } from "react";
import { applyMcpGrants } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";
import {
  type ToolPolicyConflictCode,
  formatToolPolicyError,
} from "./useTools.ts";

interface ApplyMcpGrantsOutcome {
  readonly ok: boolean;
  readonly isConflict?: boolean;
  readonly conflictCode?: ToolPolicyConflictCode;
  readonly message?: string;
}

/** Only the selected tool can be enabled, never the approval mode. */
export function buildSessionBackfillGrantsInput(
  tool: McpToolDefinition,
  session: ToolPolicyResponse,
  global: ToolPolicyResponse,
  sessionId: string,
): ApplyMcpGrantsInput {
  const entry = global.tools.find(item => item.toolId === tool.toolId);
  const changes = [{ toolId: tool.toolId, choice: "enabled" as const, fingerprint: tool.fingerprint }];
  return {
    serviceId: tool.serviceId,
    ...(!entry?.effective ? { global: { expectedVersion: global.version, changes } } : {}),
    session: { id: sessionId, expectedVersion: session.version, changes },
  };
}

/**
 * Coordinates explicit cross-scope MCP grant submissions via `POST /api/tools/mcp-grants`.
 * Never maintains a second permission cache and never auto-retries on `412` conflicts:
 * refreshes affected server-authoritative caches after `204` or asks the user to review on `412`.
 */
export function useApplyMcpGrants() {
  const queryClient = useQueryClient();
  const toast = useAppToast();
  const submittingRef = useRef(false);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const invalidateAffectedCaches = useCallback(
    async (input: ApplyMcpGrantsInput) => {
      const invalidations: Array<Promise<unknown>> = [
        queryClient.invalidateQueries({ queryKey: queryKeys.toolCatalog() }),
        queryClient.invalidateQueries({
          queryKey: queryKeys.promptInspectorRoot(),
        }),
      ];

      if (input.global) {
        invalidations.push(
          queryClient.invalidateQueries({
            queryKey: queryKeys.globalToolPolicy(),
          }),
          queryClient.invalidateQueries({
            queryKey: queryKeys.sessionToolPolicyRoot(),
          }),
        );
      } else if (input.session) {
        invalidations.push(queryClient.invalidateQueries({
          queryKey: queryKeys.sessionToolPolicy(input.session.id),
        }));
      }

      await Promise.all(invalidations);
    },
    [queryClient],
  );

  const submit = useCallback(
    async (
      input: ApplyMcpGrantsInput,
      options?: { readonly successMessage?: string; readonly silentToast?: boolean },
    ): Promise<ApplyMcpGrantsOutcome> => {
      if (submittingRef.current) {
        return { ok: false, message: "正在提交工具授权，请稍候" };
      }
      submittingRef.current = true;
      setIsSubmitting(true);
      try {
        await applyMcpGrants(input);
        await invalidateAffectedCaches(input);
        if (!options?.silentToast) {
          toast.success(options?.successMessage ?? "已保存工具授权");
        }
        return { ok: true };
      } catch (err) {
        const parsed = formatToolPolicyError(err, "无法保存工具授权");
        if (parsed.isConflict) {
          await invalidateAffectedCaches(input);
          return {
            ok: false,
            isConflict: true,
            conflictCode: parsed.conflictCode,
            message: parsed.message,
          };
        }
        toast.error("授权未生效", parsed.message);
        return { ok: false, message: parsed.message };
      } finally {
        submittingRef.current = false;
        setIsSubmitting(false);
      }
    },
    [invalidateAffectedCaches, toast],
  );

  return {
    isSubmitting,
    submit,
  } as const;
}
