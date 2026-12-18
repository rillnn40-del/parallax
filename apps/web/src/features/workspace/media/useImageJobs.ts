import type { ImageJobInput, ImagePanel, ImagePreferenceInput } from "@parallax/shared";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { readApiJson } from "../../../lib/api.ts";
import { queryKeys } from "../../../lib/queryKeys.ts";
import { useAppToast } from "../shared/AppToastProvider.tsx";

export function useImageJobs(sessionId: string, leaf: string | null, enabled: boolean) {
  const client = useQueryClient();
  const toast = useAppToast();
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const root = "/api/media/jobs";
  const suffix = "?sessionId=" + encodeURIComponent(sessionId);
  const key = ["image-jobs", sessionId, leaf] as const;
  const query = useQuery({
    queryKey: key, enabled: enabled && !!sessionId, retry: false, staleTime: 0, gcTime: 0,
    queryFn: async ({ signal }) => readApiJson<ImagePanel>(await fetch(root + suffix, { signal })),
    refetchInterval: q => q.state.data?.items?.some(item => item.status === "queued" || item.status === "running")
      ? 1500 : false,
  });
  async function change(path: string, method: string, body?: ImageJobInput | ImagePreferenceInput) {
    if (locked.current) return false;
    locked.current = true;
    setBusy(true);
    try {
      await readApiJson(await fetch(path, {
        method, ...(body ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
      }));
      await client.invalidateQueries({ queryKey: ["image-jobs", sessionId] });
      void client.invalidateQueries({ queryKey: queryKeys.sessionToolExecutions(sessionId) });
      return true;
    } catch {
      toast.error("图片操作未确认", "请核对当前会话、模型和任务记录，避免重复付费。");
      await client.invalidateQueries({ queryKey: ["image-jobs", sessionId] });
      return false;
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return {
    query, busy, sessionId, leaf,
    submit: (input: ImageJobInput) => change(root, "POST", input),
    cancel: (id: string) => change(root + "/" + encodeURIComponent(id) + suffix, "DELETE"),
    save: (input: ImagePreferenceInput) => change("/api/media/preferences", "PUT", input),
  };
}

export type JobControls = ReturnType<typeof useImageJobs>;
