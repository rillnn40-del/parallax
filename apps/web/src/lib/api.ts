import type { AppType } from "@parallax/server/app";
import type {
  ApiErrorEnvelope,
  ApplyMcpGrantsInput,
  CharacterDto,
  CreateMcpServerInput,
  CreatePromptPresetInput,
  CreateProgramInput,
  CreateWorkspaceInput,
  ProgramDto,
  ProgramListResponse,
  SessionProgramsResponse,
  TrustProgramInput,
  UpdateProgramInput,
  UpdateSessionProgramsInput,
  ExecutionPreviewStatusResponse,
  LoopForkSessionInput,
  LorebookDto,
  McpConnection,
  McpServerDto,
  PromptPresetDto,
  PromptPresetsResponse,
  ReplacePromptBlocksInput,
  ResolveToolApprovalInput,
  SessionDetailDto,
  SessionExportFormat,
  SessionSkillsResponse,
  SessionWorkspacesResponse,
  SkillDetailResponse,
  SkillListResponse,
  SkillSummaryDto,
  SetMcpTrustInput,
  TestDateTimeResponse,
  ToolCatalogResponse,
  ToolExecution,
  ToolPolicyResponse,
  ResolveToolBindingsInput,
  ToolResultBindings,
  ToolResultDetail,
  ToolResultList,
  ToolResultOverview,
  UpdateMcpPreferencesInput,
  UpdateMcpServerInput,
  UpdatePromptPresetInput,
  UpdateSessionToolPolicyInput,
  UpdateSessionSkillsInput,
  UpdateSessionWorkspacesInput,
  UpdateSkillGlobalInput,
  UpdateSkillSettingsInput,
  UpdateToolPolicyInput,
  UpdateWorkspaceInput,
  ValidateWorkspacePathResponse,
  WorkspaceDto,
  WorkspaceListResponse,
  WorkspacePreviewResponse,
} from "@parallax/shared";
import { hc } from "hono/client";

export const apiClient = hc<AppType>("/", {
  init: {
    credentials: "same-origin",
  },
});

export class ApiHttpError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "ApiHttpError";
    this.status = status;
    this.code = code;
  }
}

export function isConflictError(err: unknown): boolean {
  return (
    err instanceof ApiHttpError &&
    (err.status === 412 || err.code === "CONFLICT_STALE_VERSION")
  );
}

export async function readApiError(
  res: Response,
): Promise<{ readonly code: string; readonly message: string }> {
  try {
    const data = (await res.json()) as Partial<ApiErrorEnvelope>;
    if (data.error && typeof data.error.message === "string") {
      return {
        code: data.error.code || `HTTP_${String(res.status)}`,
        message: data.error.message,
      };
    }
  } catch {
    // Fallback when body is empty or non-JSON
  }
  return {
    code: `HTTP_${String(res.status)}`,
    message: `请求失败（HTTP ${String(res.status)}）`,
  };
}

export async function readApiJson<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const err = await readApiError(res);
    throw new ApiHttpError(err.message, res.status, err.code);
  }
  return (await res.json()) as T;
}

export async function assertApiOk(res: Response): Promise<void> {
  if (!res.ok) {
    const err = await readApiError(res);
    throw new ApiHttpError(err.message, res.status, err.code);
  }
}

export function parseDownloadFilename(
  contentDisposition: string | null,
  fallbackBase: string,
  format: "png" | "json" | "jsonl",
): string {
  if (contentDisposition) {
    const utf8Match = /filename\*\s*=\s*UTF-8''([^;\r\n]+)/i.exec(
      contentDisposition,
    );
    if (utf8Match?.[1]) {
      try {
        const decoded = decodeURIComponent(utf8Match[1]).replace(
          /[/\\?%*:|"<>]/g,
          "_",
        );
        if (decoded.trim().length > 0) {
          return decoded;
        }
      } catch {
        // Fallback to plain filename header or character name
      }
    }
    const plainMatch = /filename\s*=\s*"?([^";\r\n]+)"?/i.exec(
      contentDisposition,
    );
    if (plainMatch?.[1]) {
      const cleaned = plainMatch[1].replace(/[/\\?%*:|"<>]/g, "_").trim();
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }
  const safeBase =
    fallbackBase.trim().replace(/[/\\?%*:|"<>]/g, "_") || "character";
  return `${safeBase}.${format}`;
}

export async function uploadCharacterCardFile(
  file: File,
): Promise<CharacterDto> {
  const formData = new FormData();
  formData.append("file", file);
  const res = await fetch("/api/characters/import", {
    method: "POST",
    credentials: "same-origin",
    body: formData,
  });
  return readApiJson<CharacterDto>(res);
}

export async function downloadCharacterCardExport(
  characterId: string,
  format: "json" | "png",
  fallbackName = "character",
): Promise<{ readonly blob: Blob; readonly filename: string }> {
  const res = await fetch(
    `/api/characters/${encodeURIComponent(characterId)}/export?format=${format}`,
    {
      credentials: "same-origin",
    },
  );
  await assertApiOk(res);
  const blob = await res.blob();
  const filename = parseDownloadFilename(
    res.headers.get("Content-Disposition"),
    fallbackName,
    format,
  );
  return { blob, filename };
}

export interface LorebookImportRequestOptions {
  readonly characterId?: string | null;
  readonly name?: string;
  readonly fetchImpl?: typeof fetch;
}

export async function uploadLorebookJsonFile(
  file: File,
  options?: LorebookImportRequestOptions,
): Promise<LorebookDto> {
  const formData = new FormData();
  formData.append("file", file);
  const charId = options?.characterId?.trim();
  if (charId) {
    formData.append("characterId", charId);
  }
  const explicitName = options?.name?.trim();
  if (explicitName) {
    formData.append("name", explicitName);
  }
  const fetchFn = options?.fetchImpl ?? fetch;
  const res = await fetchFn("/api/lorebooks/import", {
    method: "POST",
    credentials: "same-origin",
    body: formData,
  });
  return readApiJson<LorebookDto>(res);
}

export async function importLorebookJsonPayload(
  payload: unknown,
  options?: LorebookImportRequestOptions,
): Promise<LorebookDto> {
  const search = new URLSearchParams();
  const charId = options?.characterId?.trim();
  if (charId) {
    search.set("characterId", charId);
  }
  const explicitName = options?.name?.trim();
  if (explicitName) {
    search.set("name", explicitName);
  }
  const qs = search.toString();
  const url = qs ? `/api/lorebooks/import?${qs}` : "/api/lorebooks/import";
  const fetchFn = options?.fetchImpl ?? fetch;
  const res = await fetchFn(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  return readApiJson<LorebookDto>(res);
}

export async function downloadLorebookExport(
  lorebookId: string,
  fallbackName = "lorebook",
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly blob: Blob; readonly filename: string }> {
  const res = await fetchImpl(
    `/api/lorebooks/${encodeURIComponent(lorebookId)}/export`,
    {
      credentials: "same-origin",
    },
  );
  await assertApiOk(res);
  const blob = await res.blob();
  const filename = parseDownloadFilename(
    res.headers.get("Content-Disposition"),
    fallbackName,
    "json",
  );
  return { blob, filename };
}

export async function downloadSessionExport(
  sessionId: string,
  format: SessionExportFormat,
  fallbackName = "session",
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly blob: Blob; readonly filename: string }> {
  const res = await fetchImpl(
    `/api/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`,
    {
      credentials: "same-origin",
    },
  );
  await assertApiOk(res);
  const blob = await res.blob();
  const filename = parseDownloadFilename(
    res.headers.get("Content-Disposition"),
    fallbackName,
    format,
  );
  return { blob, filename };
}

export async function fetchPromptPresets(): Promise<PromptPresetsResponse> {
  const res = await apiClient.api.presets.$get();
  return readApiJson<PromptPresetsResponse>(res);
}

export async function createPromptPreset(
  input: CreatePromptPresetInput,
): Promise<PromptPresetDto> {
  const res = await apiClient.api.presets.$post({
    json: input,
  });
  return readApiJson<PromptPresetDto>(res);
}

export async function updatePromptPreset(
  presetId: string,
  input: UpdatePromptPresetInput,
): Promise<PromptPresetDto> {
  const res = await apiClient.api.presets[":id"].$patch({
    param: { id: presetId },
    json: input,
  });
  return readApiJson<PromptPresetDto>(res);
}

export async function replacePromptPresetBlocks(
  presetId: string,
  input: ReplacePromptBlocksInput,
): Promise<PromptPresetDto> {
  const res = await apiClient.api.presets[":id"].blocks.$put({
    param: { id: presetId },
    json: input,
  });
  return readApiJson<PromptPresetDto>(res);
}

export async function deletePromptPreset(presetId: string): Promise<void> {
  const res = await apiClient.api.presets[":id"].$delete({
    param: { id: presetId },
  });
  await assertApiOk(res);
}

export async function loopForkSession(
  sessionId: string,
  input: LoopForkSessionInput,
): Promise<SessionDetailDto> {
  const res = await apiClient.api.sessions[":id"]["loop-fork"].$post({
    param: { id: sessionId },
    json: input,
  });
  return readApiJson<SessionDetailDto>(res);
}

export async function fetchToolCatalog(): Promise<ToolCatalogResponse> {
  const res = await apiClient.api.tools.$get();
  return readApiJson<ToolCatalogResponse>(res);
}

export async function fetchGlobalToolPolicy(): Promise<ToolPolicyResponse> {
  const res = await apiClient.api.tools.policy.$get();
  return readApiJson<ToolPolicyResponse>(res);
}

export async function patchGlobalToolPolicy(
  input: UpdateToolPolicyInput,
): Promise<ToolPolicyResponse> {
  const res = await apiClient.api.tools.policy.$patch({
    json: input,
  });
  return readApiJson<ToolPolicyResponse>(res);
}

export async function fetchCharacterToolPolicy(
  characterId: string,
): Promise<ToolPolicyResponse> {
  const res = await apiClient.api.characters[":id"]["tool-policy"].$get({
    param: { id: characterId },
  });
  return readApiJson<ToolPolicyResponse>(res);
}

export async function patchCharacterToolPolicy(
  characterId: string,
  input: UpdateToolPolicyInput,
): Promise<ToolPolicyResponse> {
  const res = await apiClient.api.characters[":id"]["tool-policy"].$patch({
    param: { id: characterId },
    json: input,
  });
  return readApiJson<ToolPolicyResponse>(res);
}

export async function fetchSessionToolPolicy(
  sessionId: string,
): Promise<ToolPolicyResponse> {
  const res = await apiClient.api.sessions[":id"]["tool-policy"].$get({
    param: { id: sessionId },
  });
  return readApiJson<ToolPolicyResponse>(res);
}

export async function patchSessionToolPolicy(
  sessionId: string,
  input: UpdateSessionToolPolicyInput,
): Promise<ToolPolicyResponse> {
  const res = await apiClient.api.sessions[":id"]["tool-policy"].$patch({
    param: { id: sessionId },
    json: input,
  });
  return readApiJson<ToolPolicyResponse>(res);
}

export async function testSessionDateTimeTool(
  sessionId: string,
): Promise<TestDateTimeResponse> {
  const res = await apiClient.api.sessions[":id"].tools.datetime.test.$post({
    param: { id: sessionId },
    json: {},
  });
  return readApiJson<TestDateTimeResponse>(res);
}

export interface ToolExecutionListResponse {
  readonly items: readonly ToolExecution[];
  readonly nextCursor: string | null;
  readonly serverNowMs: number;
}

export interface FetchToolExecutionsOptions {
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly pendingOnly?: boolean;
}

export async function fetchSessionToolExecutions(
  sessionId: string,
  options?: FetchToolExecutionsOptions,
): Promise<ToolExecutionListResponse> {
  const search = new URLSearchParams();
  if (options?.cursor) {
    search.set("cursor", options.cursor);
  }
  if (options?.limit !== undefined) {
    search.set("limit", String(options.limit));
  }
  if (options?.pendingOnly !== undefined) {
    search.set("pendingOnly", options.pendingOnly ? "true" : "false");
  }
  const qs = search.toString();
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-executions${
    qs ? `?${qs}` : ""
  }`;
  const res = await fetch(url, { credentials: "same-origin" });
  return readApiJson<ToolExecutionListResponse>(res);
}

export async function getToolExecutionPreviewStatus(
  sessionId: string,
  executionId: string,
): Promise<ExecutionPreviewStatusResponse> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-executions/${encodeURIComponent(executionId)}/preview-status`;
  const res = await fetch(url, { credentials: "same-origin" });
  return readApiJson<ExecutionPreviewStatusResponse>(res);
}

export async function resolveToolApproval(
  approvalId: string,
  input: ResolveToolApprovalInput,
): Promise<ToolExecution> {
  const res = await apiClient.api["tool-approvals"][":id"].resolve.$post({
    param: { id: approvalId },
    json: input,
  });
  return readApiJson<ToolExecution>(res);
}

export interface FetchToolResultsOptions {
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly q?: string;
  readonly saved?: "true" | "false";
}

export async function fetchSessionToolResults(
  sessionId: string,
  options?: FetchToolResultsOptions,
): Promise<ToolResultList> {
  const search = new URLSearchParams();
  if (options?.cursor) {
    search.set("cursor", options.cursor);
  }
  if (options?.limit !== undefined) {
    search.set("limit", String(options.limit));
  }
  const trimmedQ = options?.q?.trim();
  if (trimmedQ && trimmedQ.length > 0) {
    search.set("q", trimmedQ.slice(0, 120));
  }
  if (options?.saved === "true" || options?.saved === "false") {
    search.set("saved", options.saved);
  }
  const qs = search.toString();
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-results${
    qs ? `?${qs}` : ""
  }`;
  const res = await fetch(url, { credentials: "same-origin" });
  return readApiJson<ToolResultList>(res);
}

export async function fetchSessionToolResultOverview(
  sessionId: string,
): Promise<ToolResultOverview> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/overview`;
  const res = await fetch(url, { credentials: "same-origin" });
  return readApiJson<ToolResultOverview>(res);
}

export async function resolveSessionToolResultBindings(
  sessionId: string,
  input: ResolveToolBindingsInput,
): Promise<ToolResultBindings> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/bindings`;
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<ToolResultBindings>(res);
}

export async function fetchSessionToolResultDetail(
  sessionId: string,
  executionId: string,
): Promise<ToolResultDetail> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/${encodeURIComponent(executionId)}`;
  const res = await fetch(url, { credentials: "same-origin" });
  return readApiJson<ToolResultDetail>(res);
}

export async function pinSessionToolResult(
  sessionId: string,
  executionId: string,
): Promise<void> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/${encodeURIComponent(executionId)}/pin`;
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  await assertApiOk(res);
}

export async function unpinSessionToolResult(
  sessionId: string,
  executionId: string,
): Promise<void> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/${encodeURIComponent(executionId)}/unpin`;
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  });
  await assertApiOk(res);
}

export async function deleteSessionToolResult(
  sessionId: string,
  executionId: string,
): Promise<void> {
  const url = `/api/sessions/${encodeURIComponent(sessionId)}/tool-results/${encodeURIComponent(executionId)}`;
  const res = await fetch(url, {
    method: "DELETE",
    credentials: "same-origin",
  });
  await assertApiOk(res);
}

export interface McpServerListResponse {
  readonly servers: readonly McpServerDto[];
  readonly serverNowMs: number;
}

export async function fetchMcpServers(): Promise<McpServerListResponse> {
  const res = await apiClient.api.mcp.servers.$get();
  return readApiJson<McpServerListResponse>(res);
}

export async function createMcpServer(
  input: CreateMcpServerInput,
): Promise<McpServerDto> {
  const res = await apiClient.api.mcp.servers.$post({
    json: input,
  });
  return readApiJson<McpServerDto>(res);
}

export async function applyMcpGrants(
  input: ApplyMcpGrantsInput,
): Promise<void> {
  const res = await apiClient.api.tools["mcp-grants"].$post({
    json: input,
  });
  await assertApiOk(res);
}

export async function updateMcpServer(
  id: string,
  input: UpdateMcpServerInput,
): Promise<McpServerDto> {
  const res = await apiClient.api.mcp.servers[":id"].$put({
    param: { id },
    json: input,
  });
  return readApiJson<McpServerDto>(res);
}

export async function patchMcpServerPreferences(
  id: string,
  input: UpdateMcpPreferencesInput,
): Promise<McpServerDto> {
  const res = await apiClient.api.mcp.servers[":id"].$patch({
    param: { id },
    json: input,
  });
  return readApiJson<McpServerDto>(res);
}

export async function setMcpServerTrust(
  id: string,
  input: SetMcpTrustInput,
): Promise<McpServerDto> {
  const res = await apiClient.api.mcp.servers[":id"].trust.$post({
    param: { id },
    json: input,
  });
  return readApiJson<McpServerDto>(res);
}

export async function deleteMcpServer(
  id: string,
  expectedVersion: number,
): Promise<void> {
  const res = await apiClient.api.mcp.servers[":id"].$delete({
    param: { id },
    json: { expectedVersion },
  });
  await assertApiOk(res);
}

export async function fetchMcpServerConnection(
  id: string,
): Promise<McpConnection> {
  const res = await apiClient.api.mcp.servers[":id"].connection.$get({
    param: { id },
  });
  return readApiJson<McpConnection>(res);
}

export async function testMcpServerConnection(
  id: string,
  expectedVersion: number,
): Promise<void> {
  const res = await apiClient.api.mcp.servers[":id"].test.$post({
    param: { id },
    json: { expectedVersion },
  });
  await assertApiOk(res);
}

export async function connectMcpServer(
  id: string,
  expectedVersion: number,
): Promise<McpConnection> {
  const res = await apiClient.api.mcp.servers[":id"].connect.$post({
    param: { id },
    json: { expectedVersion },
  });
  return readApiJson<McpConnection>(res);
}

export async function refreshMcpServerTools(
  id: string,
  expectedVersion: number,
): Promise<McpConnection> {
  const res = await apiClient.api.mcp.servers[":id"].refresh.$post({
    param: { id },
    json: { expectedVersion },
  });
  return readApiJson<McpConnection>(res);
}

export async function disconnectMcpServer(
  id: string,
  expectedVersion: number,
): Promise<McpConnection> {
  const res = await apiClient.api.mcp.servers[":id"].disconnect.$post({
    param: { id },
    json: { expectedVersion },
  });
  return readApiJson<McpConnection>(res);
}

export async function fetchWorkspaces(): Promise<WorkspaceListResponse> {
  const res = await fetch("/api/workspaces", {
    credentials: "same-origin",
  });
  return readApiJson<WorkspaceListResponse>(res);
}

export async function validateWorkspacePath(
  path: string,
): Promise<ValidateWorkspacePathResponse> {
  const res = await fetch("/api/workspaces/validate", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ path }),
  });
  return readApiJson<ValidateWorkspacePathResponse>(res);
}

export async function createWorkspace(
  input: CreateWorkspaceInput,
): Promise<WorkspaceDto> {
  const res = await fetch("/api/workspaces", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<WorkspaceDto>(res);
}

export async function updateWorkspace(
  id: string,
  input: UpdateWorkspaceInput,
): Promise<WorkspaceDto> {
  const res = await fetch(`/api/workspaces/${encodeURIComponent(id)}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<WorkspaceDto>(res);
}

export async function deleteWorkspace(id: string): Promise<void> {
  const res = await fetch(`/api/workspaces/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  if (!res.ok) {
    await readApiJson<never>(res);
  }
}

export async function fetchWorkspacePreview(
  id: string,
  relativePath = "",
): Promise<WorkspacePreviewResponse> {
  const qs = relativePath
    ? `?path=${encodeURIComponent(relativePath)}`
    : "";
  const res = await fetch(
    `/api/workspaces/${encodeURIComponent(id)}/preview${qs}`,
    { credentials: "same-origin" },
  );
  return readApiJson<WorkspacePreviewResponse>(res);
}

export async function fetchSessionWorkspaces(
  sessionId: string,
): Promise<SessionWorkspacesResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/workspaces`,
    { credentials: "same-origin" },
  );
  return readApiJson<SessionWorkspacesResponse>(res);
}

export async function updateSessionWorkspaces(
  sessionId: string,
  input: UpdateSessionWorkspacesInput,
): Promise<SessionWorkspacesResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/workspaces`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  return readApiJson<SessionWorkspacesResponse>(res);
}

export async function fetchSkills(): Promise<SkillListResponse> {
  const res = await fetch("/api/skills", { credentials: "same-origin" });
  return readApiJson<SkillListResponse>(res);
}

export async function refreshSkills(): Promise<SkillListResponse> {
  const res = await fetch("/api/skills/refresh", {
    method: "POST",
    credentials: "same-origin",
  });
  return readApiJson<SkillListResponse>(res);
}

export async function fetchSkillDetail(
  id: string,
  refPath?: string,
): Promise<SkillDetailResponse> {
  const qs = refPath ? `?ref=${encodeURIComponent(refPath)}` : "";
  const res = await fetch(`/api/skills/${encodeURIComponent(id)}${qs}`, {
    credentials: "same-origin",
  });
  return readApiJson<SkillDetailResponse>(res);
}

export async function updateSkillGlobal(
  id: string,
  input: UpdateSkillGlobalInput,
): Promise<SkillSummaryDto> {
  const res = await fetch(`/api/skills/${encodeURIComponent(id)}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<SkillSummaryDto>(res);
}

export async function updateSkillSettings(
  input: UpdateSkillSettingsInput,
): Promise<SkillListResponse> {
  const res = await fetch("/api/skills/settings", {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<SkillListResponse>(res);
}

export async function fetchSessionSkills(
  sessionId: string,
): Promise<SessionSkillsResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
    { credentials: "same-origin" },
  );
  return readApiJson<SessionSkillsResponse>(res);
}

export async function updateSessionSkills(
  sessionId: string,
  input: UpdateSessionSkillsInput,
): Promise<SessionSkillsResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/skills`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  return readApiJson<SessionSkillsResponse>(res);
}

export function formatCalibratedRelativeTime(
  targetMs: number | null | undefined,
  clientNowMs: number,
  serverOffsetMs = 0,
): string {
  if (
    targetMs === null ||
    targetMs === undefined ||
    !Number.isFinite(targetMs)
  ) {
    return "—";
  }

  const calibratedNowMs = clientNowMs + serverOffsetMs;
  const elapsedSeconds = Math.max(
    0,
    Math.floor((calibratedNowMs - targetMs) / 1000),
  );

  if (elapsedSeconds < 5) {
    return "刚刚";
  }
  if (elapsedSeconds < 60) {
    return `${String(elapsedSeconds)} 秒前`;
  }
  const minutes = Math.floor(elapsedSeconds / 60);
  if (minutes < 60) {
    return `${String(minutes)} 分钟前`;
  }
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    return `${String(hours)} 小时前`;
  }
  const days = Math.floor(hours / 24);
  if (days === 1) {
    return "昨天";
  }
  return `${String(days)} 天前`;
}

export async function fetchPrograms(): Promise<ProgramListResponse> {
  const res = await fetch("/api/programs", { credentials: "same-origin" });
  return readApiJson<ProgramListResponse>(res);
}

export async function createProgram(input: CreateProgramInput): Promise<ProgramDto> {
  const res = await fetch("/api/programs", {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<ProgramDto>(res);
}

export async function updateProgram(
  id: string,
  input: UpdateProgramInput,
): Promise<ProgramDto> {
  const res = await fetch(`/api/programs/${encodeURIComponent(id)}`, {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<ProgramDto>(res);
}

export async function trustProgram(
  id: string,
  input: TrustProgramInput,
): Promise<ProgramDto> {
  const res = await fetch(`/api/programs/${encodeURIComponent(id)}/trust`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<ProgramDto>(res);
}

export async function revokeProgramTrust(
  id: string,
  input: TrustProgramInput,
): Promise<ProgramDto> {
  const res = await fetch(`/api/programs/${encodeURIComponent(id)}/revoke-trust`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  return readApiJson<ProgramDto>(res);
}

export async function deleteProgram(id: string): Promise<{ deleted: true }> {
  const res = await fetch(`/api/programs/${encodeURIComponent(id)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  return readApiJson<{ deleted: true }>(res);
}

export async function fetchSessionPrograms(
  sessionId: string,
): Promise<SessionProgramsResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/programs`,
    { credentials: "same-origin" },
  );
  return readApiJson<SessionProgramsResponse>(res);
}

export async function updateSessionPrograms(
  sessionId: string,
  input: UpdateSessionProgramsInput,
): Promise<SessionProgramsResponse> {
  const res = await fetch(
    `/api/sessions/${encodeURIComponent(sessionId)}/programs`,
    {
      method: "PATCH",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    },
  );
  return readApiJson<SessionProgramsResponse>(res);
}
