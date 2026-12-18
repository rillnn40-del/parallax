import { tmpdir } from "node:os";
import { delimiter, extname, isAbsolute, join } from "node:path";
import { access, constants, stat } from "node:fs/promises";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { McpConnectionSchema, type CreateMcpServerInput } from "@parallax/shared";
import * as v from "valibot";
import { AppError } from "../../lib/errors.ts";
import { openFixedEndpoint } from "../../lib/fixed-endpoint.ts";
import { raceWithAbort, type LookupFn } from "../../lib/outbound.ts";
import { displayContent } from "../tools/result-content.ts";
import { containsSecret, serviceSecrets } from "./privacy.ts";
import {
  type ObservedWireInput,
  describeTool,
  digest,
  observeInputs,
} from "./definitions.ts";

/** Resolve a bare command name on PATH (and PATHEXT on Windows) before spawning, so a missing command is named on every platform. */
async function commandOnPath(command: string, env: Readonly<Record<string, string>> | undefined): Promise<boolean> {
  const pathValue = env?.["PATH"] ?? env?.["Path"] ?? process.env["PATH"] ?? "";
  const extensions = process.platform === "win32" && extname(command) === ""
    ? (process.env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean)
    : [""];
  for (const directory of pathValue.split(delimiter)) {
    if (!directory) continue;
    for (const extension of extensions) {
      const file = await stat(join(directory, command + extension)).catch(() => null);
      if (file?.isFile()) return true;
    }
  }
  return false;
}

/** Only the launch failures a user can fix from the form are surfaced by name. */
function spawnErrorCode(error: unknown): "ENOENT" | "EACCES" | undefined {
  const code = error !== null && typeof error === "object" && "code" in error ? (error as { code?: unknown }).code : undefined;
  return code === "ENOENT" || code === "EACCES" ? code : undefined;
}

// The SDK also initiates close on handshake failure. Join its bounded child teardown.
class OwnedStdio extends StdioClientTransport {
  private closing?: Promise<void>;
  override close() {
    return this.closing ??= super.close();
  }
}

/** A single reviewed configuration. No server instructions, hints or raw schemas enter the actor catalog. */
export class DiscoverySession {
  private readonly client = new Client({ name: "parallax", version: "0.1.0" }, {
    capabilities: {}, logger: {}, listMaxPages: 8, inputRequired: { autoFulfill: false },
  });
  private readonly config: CreateMcpServerInput;
  private endpoint?: Awaited<ReturnType<typeof openFixedEndpoint>>;
  private transport?: OwnedStdio | StreamableHTTPClientTransport;
  private readonly stop = new AbortController();
  private closing = false;
  private readonly changed: () => void;
  private readonly chatKey: () => string | undefined;
  private tail: Buffer = Buffer.alloc(0);
  private wireInputs?: Map<string, ObservedWireInput>;

  constructor(config: CreateMcpServerInput, failed: () => void, changed: () => void, chatKey: () => string | undefined) {
    this.config = config;
    this.chatKey = chatKey;
    this.changed = changed;
    this.client.onclose = failed;
  }

  secrets() { return serviceSecrets(this.config, this.chatKey()); }

  diagnostic() {
    let text = this.tail.toString("utf8");
    for (const secret of this.secrets()) text = text.replaceAll(secret, "[已隐藏]");
    text = text.replace(/[\p{Cc}\p{Cf}\p{Cs}]/gu, " ").trim();
    const tail = Buffer.from(text).subarray(-2048).toString("utf8").replace(/^\uFFFD+/, "");
    return tail ? `\n本地程序：${tail}` : "";
  }

  async open(signal: AbortSignal, lookup?: LookupFn) {
    const config = this.config;
    signal.throwIfAborted();
    if (config.transport === "stdio") {
      // SDK stdio uses cross-spawn with an argv array and shell:false. Lookup
      // starts only after trust. Never pass a relative program path to a shell.
      const cwd = config.cwd ?? tmpdir();
      const absolute = isAbsolute(config.command);
      const directory = await stat(cwd).catch(() => null);
      const file = absolute ? await stat(config.command).catch(() => null) : null;
      signal.throwIfAborted();
      if ((absolute && !file?.isFile()) || !directory?.isDirectory() ||
          (process.platform === "win32" && absolute && !/\.(?:exe|cmd|bat)$/i.test(config.command))) {
        throw new AppError(502, "MCP_PROGRAM_UNAVAILABLE", "Program or working directory unavailable.");
      }
      if (!absolute && !await commandOnPath(config.command, config.env)) {
        throw new AppError(502, "MCP_PROGRAM_NOT_FOUND", "Program not found.");
      }
      if (absolute && process.platform !== "win32" && await access(config.command, constants.X_OK).then(() => false, () => true)) {
        throw new AppError(502, "MCP_PROGRAM_NOT_EXECUTABLE", "Program is not executable.");
      }
      const transport = new OwnedStdio({
        command: config.command, args: config.args, env: config.env, cwd,
        stderr: "pipe", maxBufferSize: 512 * 1024,
      });
      transport.stderr?.on("data", (chunk: Buffer) => {
        this.tail = Buffer.concat([this.tail, chunk.subarray(-8192)]).subarray(-8192);
      });
      this.transport = transport;
    } else {
      const endpoint = await openFixedEndpoint(config.url, config.useOutboundProxy, signal, lookup);
      if (signal.aborted || this.closing) {
        await endpoint.destroy();
        throw new Error("Cancelled");
      }
      this.endpoint = endpoint;
      this.transport = new StreamableHTTPClientTransport(new URL(config.url), {
        requestInit: { redirect: "manual", headers: { ...config.headers, ...(config.bearerToken ? { Authorization: `Bearer ${config.bearerToken}` } : {}) } },
        reconnectionOptions: { maxRetries: 0, maxReconnectionDelay: 0, initialReconnectionDelay: 0, reconnectionDelayGrowFactor: 1 },
        fetch: (input, init) => {
          const signals = [this.stop.signal];
          if (init?.signal) signals.push(init.signal);
          if (init?.method === "DELETE") signals.push(AbortSignal.timeout(1_000));
          else if (this.closing) throw new Error("Disconnected");
          return endpoint.fetch(input, { ...init, signal: AbortSignal.any(signals) });
        },
      });
    }
    this.transport.onmessage = message => {
      if ("method" in message && message.method === "notifications/tools/list_changed") {
        this.changed();
        return;
      }
      if (this.wireInputs && "result" in message && Array.isArray(message.result.tools)) {
        observeInputs(message.result.tools, this.wireInputs);
      }
    };
    try {
      await this.client.connect(this.transport, { signal });
    } catch (error) {
      const code = config.transport === "stdio" ? spawnErrorCode(error) : undefined;
      if (code === "ENOENT") throw new AppError(502, "MCP_PROGRAM_NOT_FOUND", "Program not found.");
      if (code === "EACCES") throw new AppError(502, "MCP_PROGRAM_NOT_EXECUTABLE", "Program is not executable.");
      throw error;
    }
    if (!this.client.getServerCapabilities()?.tools) {
      throw new AppError(502, "MCP_TOOLS_UNAVAILABLE", "Service does not advertise tools.");
    }
  }

  async discover(id: string, version: number, signal: AbortSignal) {
    const inputs = new Map<string, ObservedWireInput>();
    this.wireInputs = inputs;
    const result = await this.client.listTools(undefined, { signal, cacheMode: "bypass" })
      .finally(() => { this.wireInputs = undefined; });
    const names = new Set<string>();
    const blocked = containsSecret(this.secrets());
    if (result.tools.length > 128 || Buffer.byteLength(JSON.stringify(result)) > 512 * 1024) {
      throw new AppError(502, "MCP_TOOL_LIMIT", "Service tool list exceeds limits.");
    }
    for (const { name } of result.tools) {
      if (names.has(name) || blocked(name)) {
        throw new AppError(502, "MCP_TOOL_INVALID", "Service returned unsafe or duplicate tool names.");
      }
      names.add(name);
    }
    v.parse(McpConnectionSchema.entries.tools, Array.from(names, name => ({ name })));
    const identity = digest([this.client.getServerVersion(), this.client.getServerCapabilities()?.tools]);
    return result.tools.map(tool => describeTool(this.config, id, version, identity, tool, inputs.get(tool.name), blocked));
  }

  async call(name: string, args: Record<string, unknown>, signal: AbortSignal, privateText: (text: string) => boolean) {
    signal.throwIfAborted();
    // A pinned definition disables SDK header-mismatch rediscovery/retry. No output schema,
    // header mirroring, input fulfilment or remote annotations belong to our supported profile.
    const result = await this.client.callTool({ name, arguments: args }, {
      signal, toolDefinition: { name, inputSchema: { type: "object" } },
    });
    if (result.isError) return { kind: "error" } as const;
    const parts = result.content.flatMap(block => block.type === "text" ? [block.text] : []);
    if (parts.length > 32) return { kind: "limit" } as const;
    const secrets = containsSecret(this.secrets());
    const blocked = (s: string) => privateText(s) || secrets(s);
    const text = parts.join("\n");
    if (blocked(parts.join(""))) return { kind: "hidden" } as const;
    const image = result.content.find(block => block.type === "image" &&
      ["image/png", "image/jpeg", "image/webp"].includes(block.mimeType));
    const media = image?.type === "image" ? { image: { data: image.data, mimeType: image.mimeType } } : {};
    if (!text && !result.structuredContent && result.content.length) return { kind: "unsupported", ...media } as const;
    const plain = displayContent(text, text ? undefined : result.structuredContent, blocked);
    if (plain.kind === "unavailable") return { kind: plain.reason } as const;
    if (!("text" in plain) || typeof plain.text !== "string") return { kind: "unsupported" } as const;
    const display = result.structuredContent === undefined || plain.text !== text
      ? plain : displayContent("", result.structuredContent, blocked);
    return { kind: "text", text: plain.text, display, ...media } as const;
  }

  async close(terminate: boolean) {
    this.closing = true;
    const transport = this.transport;
    try {
      if (terminate && transport instanceof StreamableHTTPClientTransport) {
        // Session DELETE is best effort, never attempted after the user edits/revokes a target.
        await raceWithAbort(transport.terminateSession(), AbortSignal.timeout(1_100)).catch(() => undefined);
      }
      this.stop.abort();
      await this.client.close();
      if (transport instanceof OwnedStdio) await transport.close();
    } finally {
      await this.endpoint?.destroy();
    }
  }
}
