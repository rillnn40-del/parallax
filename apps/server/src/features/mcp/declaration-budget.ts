import { MCP_LIMITS, type McpToolDefinition } from "@parallax/shared";

// Policy previews and the live turn traverse the same stable catalog order.
// A new discovery creates new definition objects, invalidating the size cache.
const sizes = new WeakMap<McpToolDefinition, number>();

export class McpDeclarationBudget {
  private count = 0;
  private bytes = 0;
  omitted = 0;

  admit(def: McpToolDefinition) {
    const size = sizes.get(def) ?? Buffer.byteLength(JSON.stringify(def));
    sizes.set(def, size);
    if (this.count >= MCP_LIMITS.declarations || this.bytes + size > MCP_LIMITS.declarationBytes) {
      this.omitted++;
      return false;
    }
    this.count++;
    this.bytes += size;
    return true;
  }
}
