import { isIP, type LookupFunction } from "node:net";
import ipaddr from "ipaddr.js";
import { Agent, ProxyAgent, interceptors } from "undici";
import { AppError } from "./errors.ts";
import {
  assertSafeOutboundUrl, defaultLookup, dispatchOutboundHttpRequest, getConfiguredOutboundProxyUrl,
  parseOutboundTarget, raceWithAbort, type LookupFn,
} from "./outbound.ts";

const MAX_BYTES = 512 * 1024;
const globalV6 = ipaddr.IPv6.parse("2000::");
function blocked(): never {
  throw new AppError(400, "MCP_TARGET_BLOCKED", "Service destination is not permitted.");
}

/** Only reviewed literal loopback endpoints may avoid the public-address requirement. */
async function addresses(target: URL, lookup: LookupFn, signal: AbortSignal) {
  const host = target.hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const answer = family ? [{ address: host, family }] : await raceWithAbort(lookup(host), signal);
  if (!answer.length || answer.length > 64) blocked();
  return answer.map(({ address, family }) => {
    if ((family !== 4 && family !== 6) || isIP(address) !== family || address.includes("%")) blocked();
    if (host !== "127.0.0.1" && host !== "::1") {
      const ip = ipaddr.parse(address);
      if (ip.range() !== "unicast" || (ip instanceof ipaddr.IPv6 && !ip.match(globalV6, 3))) blocked();
    }
    return { address, family, ttl: 60_000 } as const;
  });
}

// The operator's explicit proxy can itself be on the LAN. Never let its DNS resolve metadata.
function proxyLookup(lookup: LookupFn): LookupFunction {
  return (host, options, callback) => {
    let entries: { address: string; family: number }[] = [];
    void assertSafeOutboundUrl(`https://${host}/`, { lookupFn: async hostname => {
      entries = [...await lookup(hostname)];
      return entries;
    } }).then(() => {
      const first = entries[0];
      if (!first) throw new Error("Proxy resolution failed.");
      if (options.all) callback(null, entries);
      else callback(null, first.address, first.family);
    }).catch(() => callback(new Error("Proxy resolution failed."), "", 0));
  };
}

/** Pin direct destinations only. Explicit proxies resolve the reviewed DNS name at CONNECT. */
export async function openFixedEndpoint(url: string, useProxy: boolean, signal: AbortSignal, lookup = defaultLookup) {
  const target = parseOutboundTarget(url);
  const local = target.hostname === "127.0.0.1" || target.hostname === "[::1]";
  if (target.href !== url || (local ? useProxy : target.protocol !== "https:")) blocked();
  const proxy = useProxy ? getConfiguredOutboundProxyUrl() : null;
  if (useProxy && !proxy) throw new AppError(503, "MCP_PROXY_UNAVAILABLE", "The configured proxy is not available.");
  const literal = isIP(target.hostname.replace(/^\[|\]$/g, ""));
  if (proxy && /(?:^|\.)localhost$/i.test(target.hostname)) blocked();
  const pinned = proxy && !literal ? [] : await addresses(target, lookup, signal);
  signal.throwIfAborted();
  const limits = { connections: 3, allowH2: false, connectTimeout: 5_000, maxResponseSize: MAX_BYTES };
  const agent = proxy ? new ProxyAgent({ ...limits, uri: proxy, proxyTls: { lookup: proxyLookup(lookup) } }) : new Agent(limits);
  const dispatcher = proxy || literal ? agent : agent.compose(interceptors.dns({
    lookup: (_origin, _opts, done) => done(null, pinned.map(entry => ({ ...entry }))),
  }));
  return {
    destroy: () => agent.destroy(),
    async fetch(input: string | URL | Request, init: RequestInit = {}) {
      const href = input instanceof Request ? input.url : String(input);
      if (href !== url) blocked();
      const headers = new Headers(init.headers);
      headers.set("accept-encoding", "gzip, deflate, br");
      const response = await dispatchOutboundHttpRequest({
        input: url, dispatcher, lookupFn: async () => pinned,
        init: { ...init, headers },
      });
      const encoding = response.headers.get("content-encoding");
      if ((encoding && !/^(?:identity|gzip|deflate|br)$/i.test(encoding)) || Number(response.headers.get("content-length")) > MAX_BYTES) {
        await response.body?.cancel().catch(() => undefined);
        throw new Error("Unsupported service response.");
      }
      if (!response.body) return response;
      // Undici fetch already decoded the body. Limit the expanded stream too,
      // including chunked JSON and SSE, without buffering an unbounded response.
      let bytes = 0;
      const body = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          bytes += chunk.byteLength;
          if (bytes > MAX_BYTES) throw new Error("Service response too large.");
          controller.enqueue(chunk);
        },
      }));
      const decoded = new Headers(response.headers);
      decoded.delete("content-encoding");
      decoded.delete("content-length");
      return new Response(body, { status: response.status, statusText: response.statusText, headers: decoded });
    },
  };
}
