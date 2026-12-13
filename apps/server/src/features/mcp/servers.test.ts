import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ApiErrorEnvelopeSchema, McpServerDtoSchema, McpServerListSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { closeDatabase, openDatabase } from "../../db/database.ts";
import { MIGRATIONS, runMigrations } from "../../db/migrations.ts";

const root = "/api/mcp/servers";
const secret = "private-fixture-value";
const http = { name: "Reference", transport: "http", url: "https://fixture.example.test/mcp", useOutboundProxy: false, bearerToken: secret };
const stdio = { name: "Reference", transport: "stdio", command: process.execPath, cwd: process.cwd(),
  args: ["server.mjs", "--stdio"], env: { FIXTURE_TOKEN: secret } };
const runtimes: ReturnType<typeof createServerRuntime>[] = [];
afterEach(async () => { for (const runtime of runtimes.splice(0)) await runtime.shutdown(); });
function setup(dbPath?: string) {
  const lookupFn = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
  const outboundFetchImpl = vi.fn(async () => new Response());
  const rt = createServerRuntime({ devMode: true, dbPath, lookupFn, outboundFetchImpl });
  runtimes.push(rt);
  const request = async (method: string, path: string, status: number, body?: unknown) => {
    const res = await rt.app.request(root + path, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const text = await res.text();
    expect(text).not.toContain(secret);
    expect(res.status).toBe(status);
    if (status === 204) { expect(text).toBe(""); return null; }
    const data: unknown = JSON.parse(text);
    if (status >= 400) v.parse(ApiErrorEnvelopeSchema, data);
    else if (method === "GET") v.parse(McpServerListSchema, data);
    else v.parse(McpServerDtoSchema, data);
    return data;
  };
  const create = async (config: unknown) => v.parse(v.object({ id: v.string(), version: v.literal(1), trusted: v.literal(false) }),
    await request("POST", "", 201, config));
  return { ...rt, lookupFn, outboundFetchImpl, request, create };
}

it("registers without network or implicit trust; stale decisions cannot authorize edited targets", async () => {
  const { request, create, lookupFn, outboundFetchImpl, app } = setup();
  const { id } = await create(http);
  const path = `/${id}`;
  const trust = `${path}/trust`;
  const confirm = { expectedVersion: 1, trusted: true };
  expect(await request("GET", "", 200)).toMatchObject({ servers: [{ id, hasBearerToken: true, trusted: false }] });
  await request("POST", trust, 400, { ...confirm, url: http.url });
  await request("POST", trust, 400, { expectedVersion: 1 });
  const cross = await app.request(root + trust, { method: "POST", headers: {
    origin: "https://other.example", host: "localhost", "content-type": "application/json" }, body: JSON.stringify(confirm) });
  expect(cross.status).toBe(403);
  expect(await request("POST", trust, 200, confirm)).toMatchObject({ trusted: true, version: 2 });
  await request("PUT", path, 412, { ...http, expectedVersion: 1 });
  const renamed = { ...http, bearerToken: undefined, expectedVersion: 2, name: "Revised" };
  await request("PUT", path, 400, { ...renamed, url: "https://different.example/mcp" });
  expect(await request("PUT", path, 200, renamed)).toMatchObject({ version: 3, trusted: true, hasBearerToken: true });
  await request("POST", trust, 412, confirm);
  expect(await request("PUT", path, 200, { ...renamed, expectedVersion: 3, bearerToken: null,
    url: "https://different.example/mcp" })).toMatchObject({ version: 4, trusted: false, hasBearerToken: false });
  await request("DELETE", path, 412, { expectedVersion: 3 });
  await request("DELETE", path, 204, { expectedVersion: 4 });
  await request("POST", trust, 404, confirm);
  expect(await request("GET", "", 200)).toMatchObject({ servers: [] });
  expect(lookupFn).not.toHaveBeenCalled();
  expect(outboundFetchImpl).not.toHaveBeenCalled();
});

it("isolates same-name servers, masks environment values, and serializes competing decisions", async () => {
  const { create, request, app, db } = setup();
  const a = await create(stdio);
  const b = await create(http);
  expect(a.id).not.toBe(b.id);
  const trust = (trusted: boolean) => app.request(`${root}/${a.id}/trust`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ expectedVersion: 1, trusted }) });
  const results = await Promise.all([trust(true), trust(true)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 412]);
  const list = await request("GET", "", 200);
  expect(list).toMatchObject({ servers: expect.arrayContaining([
    expect.objectContaining({ id: a.id, trusted: true, envKeys: ["FIXTURE_TOKEN"], args: stdio.args }),
    expect.objectContaining({ id: b.id, trusted: false }),
  ]) });
  expect(await request("POST", `/${a.id}/trust`, 200, { expectedVersion: 2, trusted: false }))
    .toMatchObject({ version: 3, trusted: false });
  expect(await request("PUT", `/${a.id}`, 200, { ...stdio, expectedVersion: 3, args: ["different.mjs"], env: {} }))
    .toMatchObject({ version: 4, trusted: false, envKeys: [] });
  expect(db.prepare("SELECT count(*) FROM tool_policies").pluck().get()).toBe(0);
  expect(await (await app.request("/api/bootstrap")).text()).not.toContain(secret);
});

it("rejects ambiguous targets and secret-bearing URLs or malformed payloads without echoing them", async () => {
  const { request } = setup();
  for (const url of ["file:///local", "faux://local", "http://169.254.169.254/mcp", "http://[::ffff:a9fe:a9fe]/",
    `https://${secret}@example.com`, `https://example.com/?token=${secret}`, `https://example.com/#${secret}`,
    "http://public.example.test/mcp", "https://metadata.google.internal./mcp",
    `https://example.com/${"界".repeat(700)}`, "http://127.1/mcp", "http://2130706433/mcp"]) {
    await request("POST", "", 400, { ...http, url });
  }
  for (const invalid of [{ ...http, trusted: true }, { ...http, bearerToken: `${secret}\r\nx: header` },
    { ...http, transport: secret }, { ...http, args: [] }, { ...stdio, command: "../relative-program" },
    { ...stdio, cwd: "." }, { ...stdio, env: { "A=B": secret } }, { ...stdio, env: { Path: secret, PATH: "x" } },
    { ...stdio, args: ["a\0b"] }, { ...stdio, args: Array(65).fill("x") }, { ...stdio, shell: true }]) {
    await request("POST", "", 400, invalid);
  }
  expect(await request("GET", "", 200)).toMatchObject({ servers: [] });
});

it("upgrades an existing WAL database from 0016 and persists only the explicitly trusted revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "parallax-mcp-"));
  const file = join(dir, "settings.db");
  try {
    const db = openDatabase(file);
    try { runMigrations(db, MIGRATIONS.filter(m => m.version <= 16)); } finally { closeDatabase(db); }
    const first = setup(file);
    const { id } = await first.create(stdio);
    await first.request("POST", `/${id}/trust`, 200, { expectedVersion: 1, trusted: true });
    await runtimes.pop()!.shutdown();
    const second = setup(file);
    expect(await second.request("GET", "", 200)).toMatchObject({ servers: [{ id, version: 2, trusted: true }] });
    expect(second.db.pragma("foreign_key_check")).toEqual([]);
    expect(second.lookupFn).not.toHaveBeenCalled();
    expect(second.outboundFetchImpl).not.toHaveBeenCalled();
  } finally {
    for (const rt of runtimes.splice(0)) await rt.shutdown();
    for (const item of readdirSync(dir)) unlinkSync(join(dir, item));
    rmdirSync(dir);
  }
});

it("caps the local registry and never forwards a stored credential across a proxy change", async () => {
  const { create, request } = setup();
  const { id } = await create(http);
  await request("PUT", `/${id}`, 400, { ...http, useOutboundProxy: true, bearerToken: undefined, expectedVersion: 1 });
  for (let i = 1; i < 64; i++) await create(http);
  await request("POST", "", 409, http);
  await request("DELETE", `/${id}`, 204, { expectedVersion: 1 });
  await create(http);
});

it("allows literal direct loopback, rejects implicit local exceptions and credentials in public args", async () => {
  const { create, request } = setup();
  await create({ ...http, url: "http://127.0.0.1:9080/mcp" });
  await request("POST", "", 400, { ...http, url: "http://127.0.0.1:9080/mcp", useOutboundProxy: true });
  await request("POST", "", 400, { ...http, url: "http://localhost:9080/mcp" });
  await request("POST", "", 400, { ...stdio, env: {}, args: ["--token", secret] });
  await request("POST", "", 400, { ...stdio, env: {}, args: [`--api-key=${secret}`] });
  await request("POST", "", 400, { ...stdio, args: [secret] });
  if (process.platform === "win32") {
    await request("POST", "", 400, { ...stdio, command: "\\drive-relative.exe" });
    await request("POST", "", 400, { ...stdio, command: "\\\\server\\share\\tool.exe" });
  }
});

it("rejects invalid environments rather than silently dropping keys or accepting an array", async () => {
  const { request } = setup();
  for (const env of [[], { prototype: secret }, { constructor: secret }, { ["__proto__"]: secret }]) {
    await request("POST", "", 400, { ...stdio, env });
  }
});

it("refuses trust before committing changes to a corrupt record and does not echo secrets", async () => {
  const { create, db, request } = setup();
  const { id } = await create(http);
  for (const config of [{ transport: secret }, { ...http, url: `https://example.com/?token=${secret}` }]) {
    db.prepare("UPDATE mcp_servers SET config_json=? WHERE id=?").run(JSON.stringify(config), id);
    await request("POST", `/${id}/trust`, 500, { expectedVersion: 1, trusted: true });
    expect(db.prepare("SELECT version, trusted_version FROM mcp_servers WHERE id=?").get(id))
      .toEqual({ version: 1, trusted_version: null });
    await request("GET", "", 500);
  }
  await request("DELETE", `/${id}`, 204, { expectedVersion: 1 });
});

it("upgrades trusted 0019 registrations with no automatic launch and preserves their revision", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mcp-preference-"));
  const path = join(dir, "old.db");
  try {
    const db = openDatabase(path);
    try {
      runMigrations(db, MIGRATIONS.filter(m => m.version <= 19));
      db.prepare("INSERT INTO mcp_servers VALUES (?, ?, 7, 7, 1)").run("old", JSON.stringify(http));
    } finally { closeDatabase(db); }
    const rt = setup(path);
    expect(await rt.request("GET", "", 200)).toMatchObject({ servers: [
      { id: "old", version: 7, trusted: true, autoConnect: false },
    ] });
    rt.restoreMcpConnections();
    expect(rt.lookupFn).not.toHaveBeenCalled();
    expect(rt.db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    for (const rt of runtimes.splice(0)) await rt.shutdown();
    for (const item of readdirSync(dir)) unlinkSync(join(dir, item));
    rmdirSync(dir);
  }
});

it("requires explicit trust, bounds opt-ins transactionally and clears them on security edits", async () => {
  const { create, request, lookupFn } = setup();
  const ids: string[] = [];
  for (let i = 0; i < 5; i++) ids.push(`/${(await create(http)).id}`);
  const first = ids[0]!;
  const last = ids[4]!;
  await request("POST", "", 400, { ...http, autoConnect: true });
  await request("PATCH", first, 403, { expectedVersion: 1, autoConnect: true });
  await request("PATCH", first, 400, { expectedVersion: 1, name: "name", bearerToken: null });
  for (const path of ids.slice(0, 4)) {
    expect(await request("POST", `${path}/trust`, 200, { expectedVersion: 1, trusted: true, autoConnect: true }))
      .toMatchObject({ version: 2, trusted: true, autoConnect: true });
  }
  await request("POST", `${last}/trust`, 429, { expectedVersion: 1, trusted: true, autoConnect: true });
  await request("POST", `${last}/trust`, 200, { expectedVersion: 1, trusted: true });
  await request("PATCH", last, 429, { expectedVersion: 2, autoConnect: true });
  expect(await request("POST", `${first}/trust`, 200, { expectedVersion: 2, trusted: false }))
    .toMatchObject({ trusted: false, autoConnect: false });
  await request("PATCH", last, 200, { expectedVersion: 2, autoConnect: true });
  await request("PATCH", last, 412, { expectedVersion: 2, autoConnect: false });
  expect(await request("PUT", last, 200, { ...http, bearerToken: "replaced", expectedVersion: 3 }))
    .toMatchObject({ trusted: false, autoConnect: false });
  expect(lookupFn).not.toHaveBeenCalled();
});

it("can rename stdio without resubmitting environment values; env, args, cwd and command remain trust boundaries", async () => {
  const { create, request } = setup();
  const { id } = await create(stdio);
  const path = `/${id}`;
  let version = 1;
  for (const change of [{ env: {} }, { args: [] }, { cwd: join(process.cwd(), "other") }, { command: join(process.cwd(), "other.exe") }]) {
    await request("PUT", path, 200, { ...stdio, expectedVersion: version++ });
    await request("POST", `${path}/trust`, 200, { expectedVersion: version++, trusted: true, autoConnect: true });
    expect(await request("PATCH", path, 200, { expectedVersion: version++, name: "new" }))
      .toMatchObject({ trusted: true, autoConnect: true, envKeys: ["FIXTURE_TOKEN"] });
    expect(await request("PUT", path, 200, { ...stdio, ...change, expectedVersion: version++ }))
      .toMatchObject({ trusted: false, autoConnect: false });
  }
});

it("keeps header values write-only, binds them to the endpoint and rejects ambiguous fields", async () => {
  const { request } = setup();
  const input = { ...http, url: http.url + "?tools=search", bearerToken: null };
  const saved = v.parse(McpServerDtoSchema, await request("POST", "", 201, { ...input, headers: { "x-api-key": secret } }));
  expect(saved).toMatchObject({ headerKeys: ["x-api-key"] });
  const path = `/${saved.id}`;
  expect(await request("PUT", path, 200, { ...input, expectedVersion: 1 })).toMatchObject({ headerKeys: ["x-api-key"] });
  const change = { ...input, expectedVersion: 2, useOutboundProxy: true };
  await request("PUT", path, 400, change);
  expect(await request("PUT", path, 200, { ...change, headers: {} })).toMatchObject({ headerKeys: [] });
  for (const headers of [{ Host: secret }, { "x-a": secret, "X-A": secret }, { "x-a": "x\r\na" }, { Authorization: secret },
    Object.fromEntries(Array.from({length:17}, (_, i) => [`x-${i}`, secret]))]) {
    await request("POST", "", 400, { ...input, headers });
  }
  for (const command of ["./node", "node && echo", "node|x", "../tool", "foo/bar"]) {
    await request("POST", "", 400, { ...stdio, command });
  }
});
