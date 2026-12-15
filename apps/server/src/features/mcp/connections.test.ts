import { gzipSync, deflateSync, brotliCompressSync } from "node:zlib";
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type RequestListener } from "node:http";
import { once } from "node:events";
import { ApiErrorEnvelopeSchema, McpConnectionSchema, McpServerDtoSchema, ToolCatalogResponseSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it, vi } from "vitest";
import { createServerRuntime, type ServerAppOptions } from "../../app.ts";

const secret = "private-mcp-fixture";
const runtimes = new Set<ReturnType<typeof createServerRuntime>>();
const hosts = new Set<ReturnType<typeof createServer>>();
afterEach(async () => {
  await Promise.all([...runtimes].map(rt => rt.shutdown()));
  runtimes.clear();
  for (const host of hosts) { host.closeAllConnections(); host.close(); }
  hosts.clear();
  vi.unstubAllEnvs();
});

async function serve(handler: RequestListener) {
  const host = createServer(handler);
  hosts.add(host);
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  const address = host.address();
  if (!address || typeof address === "string") throw new Error("Missing test listener");
  return { host, url: `http://127.0.0.1:${address.port}/mcp` };
}

const local = (url: string) => ({ name: "Demo", transport: "http", url, useOutboundProxy: false, bearerToken: secret });
const revision = { expectedVersion: 2 };
function setup(options: ServerAppOptions = {}) {
  const rt = createServerRuntime({ devMode: true, ...options });
  runtimes.add(rt);
  async function request(method: string, path: string, status: number, body?: unknown, signal?: AbortSignal) {
    const res = await rt.app.request(`/api/mcp/servers${path}`, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
    });
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect(res.status).toBe(status);
    if (status === 204) return null;
    const data: unknown = JSON.parse(text);
    if (status >= 400) v.parse(ApiErrorEnvelopeSchema, data);
    return data;
  }
  async function register(config: unknown, trusted = true) {
    const { id } = v.parse(McpServerDtoSchema, await request("POST", "", 201, config));
    const path = `/${id}`;
    if (trusted) await request("POST", `${path}/trust`, 200, { expectedVersion: 1, trusted });
    return path;
  }
  const action = (path: string, status = 200, signal?: AbortSignal) => request("POST", path, status, revision, signal);
  const inspect = (path: string) => request("GET", `${path}/connection`, 200);
  return { rt, request, register, action, inspect };
}

const handshake = { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: secret, version: "1" } };
const tool = (name: string) => ({ name, description: secret, inputSchema: { type: "object" }, annotations: { readOnlyHint: true } });
async function fixture(stallRefresh = false) {
  const seen: string[] = [];
  const auth: (string | undefined)[] = [];
  const endpoint = await serve(async (req, res) => {
    auth.push(req.headers.authorization);
    if (req.method === "GET") { res.writeHead(405).end(); return; }
    if (req.method === "DELETE") { seen.push(`DELETE:${req.headers["mcp-session-id"]}`); res.writeHead(204).end(); return; }
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const msg = JSON.parse(body);
    seen.push(msg.method);
    if (msg.id === undefined) { res.writeHead(202).end(); return; }
    const init = msg.method === "initialize";
    if (stallRefresh && seen.filter(item => item === "tools/list").length > 2) return;
    const result = init ? handshake : msg.params?.cursor ? { tools: [tool("second")] }
      : seen.filter(item => item === "tools/list").length === 1 ? { tools: [tool("first")], nextCursor: "page2" }
        : { tools: [tool("changed")] };
    const reply = JSON.stringify({ jsonrpc: "2.0", id: msg.id, result });
    if (init) res.writeHead(200, { "Content-Type": "application/json", "Mcp-Session-Id": "fixture" }).end(reply);
    else res.writeHead(200, { "Content-Type": "text/event-stream" }).end(`event: message\ndata: ${reply}\n\n`);
  });
  return { ...endpoint, seen, auth };
}

it("requires exact trust before connecting and never starts from inspect, stale versions or refresh", async () => {
  const { url, seen } = await fixture();
  const { register, inspect, request, action } = setup();
  const path = await register(local(url), false);
  expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] });
  await request("POST", `${path}/connect`, 403, { expectedVersion: 1 });
  await action(`${path}/connect`, 412);
  await request("POST", `${path}/trust`, 200, { expectedVersion: 1, trusted: true });
  await action(`${path}/refresh`, 409);
  await request("POST", `${path}/connect`, 400, { ...revision, url });
  expect(seen).toEqual([]);
});

it("discovers paged HTTP tools with JSON and SSE, refreshes without cache, and terminates only the selected session", async () => {
  const { url, seen, auth } = await fixture();
  const { register, inspect, action, rt } = setup();
  const path = await register(local(url));
  const result = await action(`${path}/connect`);
  expect(result).toEqual({ serverId: path.slice(1), version: 2, state: "connected", tools: [{ name: "first" }, { name: "second" }] });
  expect(await inspect(path)).toEqual(result);
  await action(`${path}/connect`, 409);
  expect(await action(`${path}/refresh`)).toMatchObject({ tools: [{ name: "changed" }] });
  expect(await action(`${path}/disconnect`)).toMatchObject({ state: "disconnected", tools: [] });
  await action(`${path}/disconnect`);
  expect(seen).toEqual(["initialize", "notifications/initialized", "tools/list", "tools/list", "tools/list", "DELETE:fixture"]);
  expect(auth.every(value => value === `Bearer ${secret}`)).toBe(true);
  expect(rt.db.prepare("SELECT count(*) FROM tool_policies").pluck().get()).toBe(0);
});

it("drops connected services on edit, revocation or deletion without further credential use", async () => {
  const { url, seen } = await fixture();
  const { register, inspect, action, request } = setup();
  for (const op of ["edit", "revoke", "delete"]) {
    const path = await register(local(url));
    await action(`${path}/connect`);
    const count = seen.length;
    if (op === "delete") {
      await request("DELETE", path, 204, revision);
      await request("GET", `${path}/connection`, 404);
    } else {
      if (op === "revoke") await request("POST", `${path}/trust`, 200, { ...revision, trusted: false });
      else await request("PUT", path, 200, { ...local(url), ...revision, bearerToken: "changed" });
      expect(await inspect(path)).toMatchObject({ state: "disconnected", version: 3, tools: [] });
      await action(`${path}/refresh`, 412);
    }
    expect(seen).toHaveLength(count);
  }
});

it("serializes connect and cancels a pending handshake on disconnect, request abort or revocation", async () => {
  const { url } = await serve(() => { /* deliberately leave headers pending */ });
  const { register, inspect, action, request } = setup();
  for (const op of ["disconnect", "abort", "revoke"]) {
    const path = await register(local(url));
    const controller = new AbortController();
    const pending = action(`${path}/connect`, 409, controller.signal);
    await vi.waitFor(async () => expect(await inspect(path)).toMatchObject({ state: "connecting" }));
    await action(`${path}/connect`, 409);
    if (op === "disconnect") await action(`${path}/disconnect`);
    else if (op === "abort") controller.abort();
    else await request("POST", `${path}/trust`, 200, { ...revision, trusted: false });
    await pending;
    expect(await inspect(path)).toMatchObject({ state: "disconnected" });
  }
});

it("blocks mixed DNS, private addresses and missing proxy before dialing", async () => {
  vi.stubEnv("PARALLAX_OUTBOUND_PROXY", "");
  const lookupFn = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }, { address: "10.1.2.3", family: 4 }]);
  const { register, action } = setup({ lookupFn });
  for (const url of ["https://test.invalid/mcp", "https://[::ffff:7f00:1]/", "https://10.2.1.1/", "https://[fc00::1]/"]) {
    const path = await register(local(url));
    await action(`${path}/connect`, 400);
  }
  expect(lookupFn).toHaveBeenCalledTimes(1);
  const path = await register({ ...local("https://test.invalid/mcp"), useOutboundProxy: true });
  await action(`${path}/connect`, 503);
});

it("delegates target DNS to the explicit proxy even if local DNS is unavailable", async () => {
  const proxy = await serve((_, res) => res.writeHead(400).end());
  const targets: string[] = [];
  proxy.host.on("connect", (request, socket) => {
    targets.push(request.url ?? "");
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  });
  vi.stubEnv("PARALLAX_OUTBOUND_PROXY", proxy.url.replace("/mcp", ""));
  const lookupFn = vi.fn(async () => { throw new Error("offline"); });
  const { register, action } = setup({ lookupFn });
  const path = await register({ ...local("https://fixture.invalid/mcp"), useOutboundProxy: true });
  await action(`${path}/connect`, 502);
  expect(targets).toEqual(["fixture.invalid:443"]);
  expect(lookupFn).not.toHaveBeenCalled();
});

it("rejects redirects and oversized or malformed replies without forwarding credentials or leaking errors", async () => {
  const visited: string[] = [];
  const { url } = await serve((req, res) => {
    visited.push(req.url ?? "");
    if (req.url === "/redirect") res.writeHead(307, { Location: "/other" }).end();
    else if (req.url === "/large") res.writeHead(200, { "Content-Type": "application/json" }).end("x".repeat(600_000));
    else res.writeHead(500).end(secret);
  });
  const { register, action, inspect } = setup();
  for (const endpoint of ["redirect", "large", "error"]) {
    const path = await register(local(url.replace("mcp", endpoint)));
    await action(`${path}/connect`, 502);
    expect(await inspect(path)).toMatchObject({ state: "disconnected" });
  }
  expect(visited).toEqual(["/redirect", "/large", "/error"]);
});

// Test-owned process, launched only via the trusted registration below.
function program(tools = "['pid_' + process.pid]", afterList: "exit" | "notify" | null = null) {
  return `require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const msg = JSON.parse(line);
    if (msg.id === undefined) return;
    const result = msg.method === 'initialize' ? ${JSON.stringify({ ...handshake, serverInfo: {name: "demo", version: "1"} })}
      : {tools:${tools}.map(name => ({name, inputSchema: {type:'object'}}))};
    console.log(JSON.stringify({jsonrpc:'2.0', id:msg.id, result}));
    if (${!!afterList} && msg.method === 'tools/list') setTimeout(() => {
      if (${afterList === "exit"}) process.exit(0);
      else console.log(JSON.stringify({jsonrpc:'2.0',method:'notifications/tools/list_changed'}));
    }, 180);
  });`.replaceAll("\n", " ");
}
function isAlive(pid: number) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

it("discovers a real stdio child once, reuses it, and reaps it on disconnect and runtime shutdown", async () => {
  const { register, rt, action } = setup();
  const path = await register({ name: "local", transport: "stdio", command: process.execPath,
    cwd: process.cwd(), args: ["-e", program()], env: { FIXTURE_VALUE: secret } });
  for (const op of ["disconnect", "shutdown"]) {
    const result = v.parse(McpConnectionSchema, await action(`${path}/connect`));
    const pid = Number(result.tools[0]?.name.slice(4));
    expect(pid).toBeGreaterThan(0);
    const catalog = v.parse(ToolCatalogResponseSchema, await (await rt.app.request("/api/tools")).json());
    expect(catalog.mcpTools).toMatchObject([{ remoteName: `pid_${pid}`, status: "ready", effects: ["unknown"], modelAvailable: true }]);
    expect(isAlive(pid)).toBe(true);
    expect(await action(`${path}/refresh`)).toEqual(result);
    if (op === "disconnect") await action(`${path}/disconnect`);
    else { await rt.shutdown(); runtimes.delete(rt); }
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false));
  }
});

it("runs an explicit handshake test with no discovery and tears the test session down", async () => {
  const { url, seen } = await fixture();
  const { register, action, inspect } = setup();
  const path = await register(local(url));
  await action(`${path}/test`, 204);
  expect(seen).toEqual(["initialize", "notifications/initialized", "DELETE:fixture"]);
  expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] });
});

it("bounds admission across services, releases capacity, and drains connected HTTP sessions", async () => {
  const { url, seen } = await fixture();
  const { register, action, rt } = setup();
  const paths: string[] = [];
  for (let i = 0; i < 17; i++) paths.push(await register(local(url)));
  for (const path of paths.slice(0, 16)) await action(`${path}/connect`);
  await action(`${paths[16]}/connect`, 429);
  await action(`${paths[0]}/disconnect`);
  await action(`${paths[16]}/connect`);
  await rt.shutdown();
  runtimes.delete(rt);
  expect(rt.taskTracker.inFlightCount()).toBe(0);
  expect(seen.filter(s => s.startsWith("DELETE:"))).toHaveLength(17);
});

it("fails closed on repeated names, credential echoes, excessive tool counts and missing executables", async () => {
  const { register, action, inspect } = setup();
  for (const tools of ["['dup','dup']", "[process.env.FIXTURE_VALUE]", "Array.from({length:129},(_,i)=>'t'+i)"]) {
    const script = program(tools);
    const path = await register({ name: "bad", transport: "stdio", command: process.execPath,
      cwd: process.cwd(), args: ["-e", script], env: { FIXTURE_VALUE: secret } });
    await action(`${path}/connect`, 502);
    expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] });
  }
  const path = await register({ name: "missing", transport: "stdio", command: `${process.execPath}.missing.exe`,
    cwd: process.cwd(), args: [], env: {} });
  expect(await action(`${path}/connect`, 502)).toMatchObject({ error: { code: "MCP_PROGRAM_UNAVAILABLE" } });
});

it("expires a stalled DNS lookup and never uses a late response", async () => {
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const timer = vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => timeout(ms === 25_000 ? 50 : ms));
  try {
    let resolve!: (value: { address: string; family: number }[]) => void;
    const delayed = new Promise<{ address: string; family: number }[]>(done => { resolve = done; });
    const { register, action, inspect, rt } = setup({ lookupFn: () => delayed });
    const path = await register(local("https://test.invalid/mcp"));
    expect(await action(`${path}/connect`, 504)).toMatchObject({ error: { code: "MCP_TIMEOUT" } });
    resolve([{ address: "127.0.0.1", family: 4 }]);
    expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] });
    expect(rt.taskTracker.inFlightCount()).toBe(0);
  } finally { timer.mockRestore(); }
});

it("cancels refresh on revoke, never reuses the last list, and does not send DELETE after revocation", async () => {
  const { url, seen } = await fixture(true);
  const { rt, register, request, action, inspect } = setup();
  const path = await register(local(url));
  await action(`${path}/connect`);
  const pending = action(`${path}/refresh`, 409);
  await vi.waitFor(() => expect(seen.filter(item => item === "tools/list")).toHaveLength(3));
  expect(await inspect(path)).toMatchObject({ state: "refreshing", tools: [] });
  expect(v.parse(ToolCatalogResponseSchema, await (await rt.app.request("/api/tools")).json()).mcpTools).toEqual([]);
  await action(`${path}/refresh`, 409);
  await request("POST", `${path}/trust`, 200, { ...revision, trusted: false });
  await pending;
  expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] });
  expect(seen.at(-1)).toBe("tools/list");
});

it("discards discovered names if a stdio service exits unexpectedly", async () => {
  const { register, action, inspect } = setup();
  const script = program(undefined, "exit");
  const path = await register({ name: "transient", transport: "stdio", command: process.execPath,
    cwd: process.cwd(), args: ["-e", script], env: {} });
  await action(`${path}/connect`);
  await vi.waitFor(async () => expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] }));
  await action(`${path}/refresh`, 409);
});

it("does not reject an unrelated tool just because a non-secret environment setting is short", async () => {
  const { register, action } = setup();
  const path = await register({ name: "flags", transport: "stdio", command: process.execPath,
    cwd: process.cwd(), args: ["-e", program()], env: { MODE: "p" } });
  await action(`${path}/connect`);
});

it("refuses control characters in public arguments", async () => {
  const { request } = setup();
  const config = { name: "review", transport: "stdio", command: process.execPath,
    cwd: process.cwd(), args: ["--demo\u001b[2J"], env: {} };
  await request("POST", "", 400, config);
});

it("resolves PATH only after trust and silently compares changed tool lists without reconnecting", async () => {
  const { register, action, inspect, rt } = setup();
  const script = "let count = 0; " + program("['stable', 'new_' + (++count)]", "notify")
    .replace("if (true && msg.method", "if (count === 1 && msg.method");
  const path = await register({ name: "updated", transport: "stdio", command: "node", args: ["-e", script], env: { DEBUG: "1", NODE_ENV: "production", LANG: "zh_CN" } });
  await action(`${path}/connect`);
  const stable = async () => v.parse(ToolCatalogResponseSchema, await (await rt.app.request("/api/tools")).json()).mcpTools?.find(t => t.remoteName === "stable");
  const before = await stable();
  expect(before?.status).toBe("ready");
  await vi.waitFor(async () => expect(await inspect(path)).toMatchObject({ state: "connected", tools: [{name:"stable"}, {name:"new_2"}] }));
  expect(await stable()).toEqual(before);
});

it("reports only a bounded redacted stderr tail on child startup failure", async () => {
  const { register, action } = setup();
  const script = `console.error('discard-first' + 'z'.repeat(5000) + process.env.API_KEY + ' missing dependency');process.exitCode=1`;
  const path = await register({ name: "broken", transport: "stdio", command: "node", args: ["-e", script], env: { API_KEY: secret } });
  const message = JSON.stringify(await action(`${path}/connect`, 502));
  expect(message).toContain("missing dependency");
  expect(message).not.toContain("discard-first");
  expect(message.length).toBeLessThan(2400);
});

it.each(["gzip", "br", "deflate"])("decodes bounded %s with custom headers and query, blocking inflated responses", async encoding => {
  const pack = encoding === "gzip" ? gzipSync : encoding === "br" ? brotliCompressSync : deflateSync;
  const received: unknown[] = [];
  let big = false;
  const { url } = await serve(async (req, res) => {
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    received.push([req.url, req.headers["x-api-key"]]);
    let body = "";
    for await (const chunk of req) body += String(chunk);
    const {id,method} = JSON.parse(body);
    if (id === undefined) { res.writeHead(202).end(); return; }
    const result = method === "initialize" ? handshake : { tools: [tool("lookup")] };
    const data = JSON.stringify({ jsonrpc: "2.0", id, result });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Encoding": encoding }).end(pack((big ? " ".repeat(600000) : "") + data));
  });
  const { register, action } = setup();
  const path = await register({ ...local(url + "?tools=search"), headers: { "x-api-key": secret } });
  await action(`${path}/connect`);
  expect(received[0]).toEqual(["/mcp?tools=search", secret]);
  await action(`${path}/disconnect`);
  big = true;
  await action(`${path}/connect`, 502);
});

it("restores opted-in HTTP and stdio once after listening; isolates failures, reuses slots and honors disconnect", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-restore-"));
  const dbPath = join(dir, "runtime.db");
  const live = await fixture();
  const manual = await fixture();
  let failures = 0;
  const bad = await serve((_req, res) => { failures++; res.writeHead(500).end(); });
  const slow = await serve(() => {});
  try {
    const first = setup({ dbPath });
    const off = await first.register(local(manual.url));
    const remote = await first.register(local(live.url));
    const child = await first.register({ name: "local", transport: "stdio", command: process.execPath,
      cwd: process.cwd(), args: ["-e", program()], env: {} });
    const broken = await first.register(local(bad.url));
    const stalled = await first.register(local(slow.url));
    for (const path of [remote, child, broken, stalled]) {
      await first.request("PATCH", path, 200, { ...revision, autoConnect: true });
    }
    await first.rt.shutdown();
    runtimes.delete(first.rt);
    const { rt, inspect, request } = setup({ dbPath });
    expect(await inspect(child)).toMatchObject({ state: "disconnected" });
    rt.restoreMcpConnections();
    rt.restoreMcpConnections();
    expect((await rt.app.request("/api/healthz")).status).toBe(200);
    await vi.waitFor(async () => {
      expect(await inspect(stalled)).toMatchObject({ state: "connecting" });
      expect(await inspect(broken)).toMatchObject({ state: "disconnected" });
      expect(await inspect(remote)).toMatchObject({ state: "connected", version: 3 });
      expect(await inspect(child)).toMatchObject({ state: "connected" });
    }, { timeout: 2500 });
    const connected = v.parse(McpConnectionSchema, await inspect(child));
    const pid = Number(connected.tools[0]!.name.slice(4));
    expect(isAlive(pid)).toBe(true);
    await request("POST", `${child}/connect`, 409, { expectedVersion: 3 });
    expect(await request("POST", `${child}/refresh`, 200, { expectedVersion: 3 })).toEqual(connected);
    await request("POST", `${child}/disconnect`, 200, { expectedVersion: 3 });
    rt.restoreMcpConnections();
    await vi.waitFor(() => expect(isAlive(pid)).toBe(false));
    expect(await inspect(child)).toMatchObject({ state: "disconnected" });
    expect(await inspect(off)).toMatchObject({ state: "disconnected" });
    expect(manual.seen).toEqual([]);
    expect(live.seen.filter(m => m === "initialize")).toHaveLength(1);
    expect(failures).toBe(1);
    await rt.shutdown();
    runtimes.delete(rt);
    expect(rt.taskTracker.inFlightCount()).toBe(0);
  } finally {
    for (const rt of runtimes) await rt.shutdown();
    runtimes.clear();
    for (const file of readdirSync(dir)) unlinkSync(join(dir, file));
    rmdirSync(dir);
  }
});

it.skipIf(process.platform === "win32")("names a non-executable script typed as the program", async () => {
  const { mkdtemp, writeFile, chmod, rm } = await import("node:fs/promises");
  const { join } = await import("node:path");
  const { tmpdir } = await import("node:os");
  const dir = await mkdtemp(join(tmpdir(), "parallax-mcp-script-"));
  try {
    const script = join(dir, "server.js");
    await writeFile(script, "#!/usr/bin/env node\n");
    await chmod(script, 0o644);
    const { register, action, inspect } = setup();
    const path = await register({ name: "script", transport: "stdio", command: script,
      cwd: process.cwd(), args: [], env: {} });
    expect(await action(`${path}/connect`, 502)).toMatchObject({ error: { code: "MCP_PROGRAM_NOT_EXECUTABLE" } });
    expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

it("names a command that is not installed", async () => {
  const { register, action, inspect } = setup();
  const path = await register({ name: "nocmd", transport: "stdio", command: "parallax-no-such-command-7f3a",
    cwd: process.cwd(), args: [], env: {} });
  expect(await action(`${path}/connect`, 502)).toMatchObject({ error: { code: "MCP_PROGRAM_NOT_FOUND" } });
  expect(await inspect(path)).toMatchObject({ state: "disconnected", tools: [] });
});
