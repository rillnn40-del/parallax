export const queryKeys = {
  usage: (range?: string) => range ? ["usage", range] as const : ["usage"] as const,
  bootstrap: () => ["bootstrap"] as const,
  sessionDetail: (sessionId: string | null) =>
    ["session-detail", sessionId] as const,
  sessionMemories: (sessionId: string | null) =>
    ["session-memories", sessionId] as const,
  sessionMemoryGraph: (sessionId: string | null) =>
    ["session-memory-graph", sessionId] as const,
  lorebooksRoot: () => ["lorebooks"] as const,
  lorebooks: (characterId: string | null) =>
    ["lorebooks", characterId] as const,
  presets: () => ["prompt-presets"] as const,
  preset: (presetId: string | null) => ["prompt-presets", presetId] as const,
  promptInspectorRoot: () => ["prompt-inspector"] as const,
  promptInspectorSession: (sessionId: string | null) =>
    ["prompt-inspector", sessionId] as const,
  promptInspector: (sessionId: string | null, directorsNote: string) =>
    ["prompt-inspector", sessionId, directorsNote] as const,
  toolCatalog: () => ["tools", "catalog"] as const,
  toolPolicyRoot: () => ["tools", "policy"] as const,
  globalToolPolicy: () => ["tools", "policy", "global"] as const,
  characterToolPolicyRoot: () => ["tools", "policy", "character"] as const,
  characterToolPolicy: (characterId: string | null) =>
    ["tools", "policy", "character", characterId] as const,
  sessionToolPolicyRoot: () => ["tools", "policy", "session"] as const,
  sessionToolPolicy: (sessionId: string | null) =>
    ["tools", "policy", "session", sessionId] as const,
  sessionToolExecutionsRoot: () => ["tools", "executions"] as const,
  sessionToolExecutions: (sessionId: string | null) =>
    ["tools", "executions", sessionId] as const,
  sessionToolExecutionsList: (
    sessionId: string | null,
    pendingOnly: boolean,
    limit = 50,
  ) =>
    [
      "tools",
      "executions",
      sessionId,
      pendingOnly ? "pending" : "all",
      limit,
    ] as const,
  sessionToolResultsRoot: () => ["tools", "results"] as const,
  sessionToolResults: (sessionId: string | null) =>
    ["tools", "results", sessionId] as const,
  sessionToolResultOverview: (sessionId: string | null) =>
    ["tools", "results", sessionId, "overview"] as const,
  sessionToolResultBindings: (sessionId: string | null, fingerprint: string) =>
    ["tools", "results", sessionId, "bindings", fingerprint] as const,
  sessionToolResultsList: (
    sessionId: string | null,
    q: string,
    saved: "all" | "true" | "false",
    limit = 30,
  ) => ["tools", "results", sessionId, "list", q, saved, limit] as const,
  sessionToolResultDetail: (
    sessionId: string | null,
    executionId: string | null,
  ) => ["tools", "results", sessionId, "detail", executionId] as const,
  mcpServers: () => ["mcp", "servers"] as const,
  mcpConnectionsRoot: () => ["mcp", "connection"] as const,
  mcpConnection: (serverId: string | null) =>
    ["mcp", "connection", serverId] as const,
  workspaces: () => ["workspaces", "list"] as const,
  workspacePreviewRoot: () => ["workspaces", "preview"] as const,
  workspacePreview: (workspaceId: string | null, relativePath: string) =>
    ["workspaces", "preview", workspaceId, relativePath] as const,
  sessionWorkspacesRoot: () => ["workspaces", "session"] as const,
  sessionWorkspaces: (sessionId: string | null) =>
    ["workspaces", "session", sessionId] as const,
  programs: () => ["programs", "list"] as const,
  sessionProgramsRoot: () => ["programs", "session"] as const,
  sessionPrograms: (sessionId: string | null) =>
    ["programs", "session", sessionId] as const,
  skillsRoot: () => ["skills"] as const,
  skillsList: () => ["skills", "list"] as const,
  skillDetail: (skillId: string | null, refPath = "") =>
    ["skills", "detail", skillId, refPath] as const,
  sessionSkillsRoot: () => ["skills", "session"] as const,
  sessionSkills: (sessionId: string | null) =>
    ["skills", "session", sessionId] as const,
  sessionDocumentsRoot: (sessionId: string | null) =>
    ["documents", "session", sessionId] as const,
  sessionDocuments: (sessionId: string | null, activeLeafId: string | null) =>
    ["documents", "session", sessionId, activeLeafId ?? "root"] as const,
} as const;
