import * as v from "valibot";

export const MCP_LIMITS = {
  connections: 16, autoConnect: 4, headers: 16, definitionBytes: 32 * 1024, declarationBytes: 128 * 1024,
  declarations: 16, argumentBytes: 64 * 1024, calls: 3, approvalMs: 300_000, discoveryMs: 25_000,
  executionMs: 20_000, resultBytes: 32 * 1024, storageBytes: 128 * 1024,
} as const;

export const isMcpCommandName = (value: string) => /^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,127}$/.test(value) && !value.includes("..");
export const hasMcpCommandMeta = (value: string) => /[\p{Cc}"'`;&|<>^%$!*?]/u.test(value);
export function hasMcpCredentialQuery(url: { searchParams: { keys(): Iterable<string> } }) {
  return [...url.searchParams.keys()].some(key => /^(?:api[-_]?key|key|auth|authorization|(?:access[-_]?)?token|password|secret|signature)$/i.test(key));
}
const headerName = v.pipe(v.string(), v.regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,95}$/),
  v.check(s => !/^(?:host|authorization|cookie|connection|upgrade|transfer-encoding|content-.*|accept(?:-.*)?|proxy-.*|mcp-.*|sec-.*|origin|referer|expect|te|trailer|keep-alive|forwarded|x-forwarded-.*|constructor|prototype)$/i.test(s)));
export const McpHeadersSchema = v.pipe(
  v.custom<Record<string, unknown>>(x => !!x && typeof x === "object" && !Array.isArray(x)
    && !["__proto__", "constructor", "prototype"].some(k => Object.hasOwn(x, k))),
  v.record(headerName, v.pipe(v.string(), v.minLength(1), v.maxLength(4096), v.regex(/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/))),
  v.maxEntries(MCP_LIMITS.headers),
  v.check(h => new Set(Object.keys(h).map(k => k.toLowerCase())).size === Object.keys(h).length),
);

export const validMcpHeaders = (value: unknown) => v.is(McpHeadersSchema, value);

const name = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80), v.regex(/^[^\p{Cc}]+$/u));
const version = v.pipe(v.number(), v.safeInteger(), v.minValue(1));
const path = v.pipe(v.string(), v.minLength(1), v.maxLength(2048), v.regex(/^[^\p{Cc}]+$/u));
const variable = v.pipe(v.string(), v.regex(/^[A-Za-z_][A-Za-z0-9_]{0,95}$/));
const env = v.pipe(
  // v.record alone accepts arrays and silently removes reserved object keys.
  v.custom<Record<string, unknown>>(value => typeof value === "object" && value !== null && !Array.isArray(value)
    && !["__proto__", "prototype", "constructor"].some(key => Object.hasOwn(value, key))),
  v.record(variable, v.pipe(v.string(), v.maxLength(4096), v.check(value => !value.includes("\0")))),
  v.maxEntries(32),
  v.check(values => new Set(Object.keys(values).map(key => key.toUpperCase())).size === Object.keys(values).length),
);
const stdio = {
  transport: v.literal("stdio"), name, command: path, cwd: v.optional(path),
  args: v.pipe(v.array(v.pipe(v.string(), v.maxLength(2048), v.regex(/^[^\p{Cc}]*$/u))), v.maxLength(64)),
};
const http = { transport: v.literal("http"), name, url: path, useOutboundProxy: v.boolean() };
const bearerToken = v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(4096), v.regex(/^[\x21-\x7e]+$/)));
const revision = { expectedVersion: version };

export const CreateMcpServerInputSchema = v.variant("transport", [
  v.strictObject({ ...stdio, env }),
  v.strictObject({ ...http, bearerToken: v.optional(bearerToken), headers: v.optional(McpHeadersSchema) }),
]);
export const UpdateMcpServerInputSchema = v.variant("transport", [
  v.strictObject({ ...revision, ...stdio, env }),
  v.strictObject({ ...revision, ...http, bearerToken: v.optional(bearerToken), headers: v.optional(McpHeadersSchema) }),
]);
export const SetMcpTrustInputSchema = v.pipe(
  v.strictObject({ ...revision, trusted: v.boolean(), autoConnect: v.optional(v.boolean()) }),
  v.check(input => input.trusted || !input.autoConnect),
);
export const UpdateMcpPreferencesInputSchema = v.pipe(
  v.strictObject({ ...revision, name: v.optional(name), autoConnect: v.optional(v.boolean()) }),
  v.check(input => input.name !== undefined || input.autoConnect !== undefined),
);
export type UpdateMcpPreferencesInput = v.InferOutput<typeof UpdateMcpPreferencesInputSchema>;
export const DeleteMcpServerInputSchema = v.strictObject(revision);

const metadata = { id: v.string(), version, trusted: v.boolean(), autoConnect: v.optional(v.boolean()), updatedAtMs: v.number() };
export const McpServerDtoSchema = v.variant("transport", [
  v.strictObject({ ...metadata, ...stdio, envKeys: v.array(variable) }),
  v.strictObject({ ...metadata, ...http, headerKeys: v.optional(v.array(headerName)), hasBearerToken: v.boolean(), bearerTokenMask: v.string() }),
]);
export const McpServerListSchema = v.strictObject({ servers: v.array(McpServerDtoSchema), serverNowMs: v.number() });
export type McpServerDto = v.InferOutput<typeof McpServerDtoSchema>;
export type CreateMcpServerInput = v.InferOutput<typeof CreateMcpServerInputSchema>;
export type UpdateMcpServerInput = v.InferOutput<typeof UpdateMcpServerInputSchema>;
export type SetMcpTrustInput = v.InferOutput<typeof SetMcpTrustInputSchema>;

export const McpConnectionInputSchema = v.strictObject(revision);
export const McpToolNameSchema = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9._-]{1,128}$/));
export const McpConnectionSchema = v.strictObject({
  serverId: v.string(), version,
  state: v.picklist(["disconnected", "connecting", "connected", "refreshing", "closing"]),
  tools: v.pipe(v.array(v.strictObject({
    name: McpToolNameSchema,
  })), v.maxLength(128)),
});
export type McpConnection = v.InferOutput<typeof McpConnectionSchema>;
export type McpConnectionInput = v.InferOutput<typeof McpConnectionInputSchema>;
