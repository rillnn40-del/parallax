/**
 * One-shot handoff between creating a new MCP server (`id === "new"`) and
 * opening the explicit trust-and-connect review dialog once `McpServerEditView`
 * remounts for the created server ID. Keeps onboarding flow inside `mcp/`
 * without leaking transient state into `WorkspaceShell.tsx`.
 */
let pendingTrustConnectServerId: string | null = null;

export function setPendingTrustConnect(serverId: string): void {
  pendingTrustConnectServerId = serverId;
}

export function consumePendingTrustConnect(serverId: string): boolean {
  if (pendingTrustConnectServerId === serverId) {
    pendingTrustConnectServerId = null;
    return true;
  }
  return false;
}
