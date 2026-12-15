import { createHash } from "node:crypto";
import { once } from "node:events";
import { ApiErrorEnvelopeSchema, CreateCharacterInputSchema } from "@parallax/shared";
import * as v from "valibot";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createServerRuntime } from "../../app.ts";
import { createCharacter } from "../characters/service.ts";
import { bindSlot, createProvider } from "../providers/service.ts";
import { createSession, getSessionDetail } from "../sessions/service.ts";
import { parseSseTranscript } from "./sse-test-helpers.ts";

const now = Date.UTC(2026, 0, 1, 12);
const modelId = "fixture-chat";
const wireSchema = v.object({
  messages: v.array(v.object({ role: v.string(), content: v.string() })),
  tools: v.optional(
    v.array(v.looseObject({ function: v.looseObject({ name: v.string() }) })),
  ),
});

function completion(text: string) {
  const chunk = {
    id: "chatcmpl-fixture", object: "chat.completion.chunk", created: now / 1000,
    model: modelId,
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }],
    usage: { prompt_tokens: 40, completion_tokens: 8, total_tokens: 48 },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
    headers: { "Content-Type": "text/event-stream" },
  });
}

function fingerprint(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
});

afterEach(() => {
  vi.useRealTimers();
});

function sessionPost(app: ReturnType<typeof createServerRuntime>["app"], id: string) {
  return (route: string, input: object) => app.request(`/api/sessions/${id}/${route}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
}

const routes = ["turns", "swipe", "continue", "impersonate"] as const;

it.each([false, true])("freezes four RP routes at provider, SSE and SQLite boundaries (tools: %s)", async (tools) => {
  const lookupFn = async () => [{ address: "93.184.216.34", family: 4 as const }];
  const requests: v.InferOutput<typeof wireSchema>[] = [];
  const replies = ["first", "sibling", "tail", "draft"];
  let fail = false;
  const runtime = createServerRuntime({
    devMode: false, lookupFn,
    outboundFetchImpl: async (_url, init) => {
      requests.push(v.parse(wireSchema, JSON.parse(String(init?.body))));
      if (fail) return new Response("unavailable", { status: 503 });
      return completion(`<think>note</think>${replies[requests.length - 1]}`);
    },
  });
  try {
    const { db, app } = runtime;
    expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
    const provider = await createProvider({ db, lookupFn }, {
      name: "Fixture", kind: "openai-compatible", baseUrl: "https://fixture.example.test/v1",
      apiKey: "fixture", defaultModel: modelId, useOutboundProxy: false,
    });
    bindSlot(db, "chat", { providerId: provider.id, modelId });
    const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, {
      name: "Mira", firstMes: "Welcome.", description: "Keeper of the archive.",
    }));
    const { session } = createSession(db, {
      characterId: character.id, title: "Archive", greetingIndex: 0,
      samplingParams: {
        ...(tools ? { toolRetrievalArm: "catalog_plus_search" as const } : {}),
        memoryExtractionEnabled: false,
      },
    });
    const post = sessionPost(app, session.id);
    const detail = () => getSessionDetail(db, session.id);
    // Full role/content fingerprints, not provider IDs, transport headers or user data.
    // Recorded against 10a7e4e; updated turnHash/tools/wirePrefixHash for search_archive compound-query prompt wording.
    const turnHash = tools
      ? "43e58f145de519463003f303abf0e53c83c3b83243eba6c8241d5bbb01c48955"
      : "8000de1913e3413f42a43fb399770c5bb05f94bb32c09d83e56fdb8c4d9fac14";
    const hashes = {
      turns: turnHash,
      swipe: turnHash,
      continue: "f73f2f6d728f7f54377b55b851da25ae26c1dace7ba9998f1a8c68b50c53ddc9",
      impersonate: "c31dc6b804f611a8da67e04a9d5d21815c5114c2e9bea27bff8c5de0c329082d",
    };
    for (const [index, route] of routes.entries()) {
      const before = detail();
      const res = await post(route, route === "turns" ? { content: "  Hello.  " } : {});
      expect(res.status).toBe(200);
      const { frames } = parseSseTranscript(await res.text());
      expect(requests).toHaveLength(index + 1);
      const wire = requests[index]!;
      const generates = route === "turns" || route === "swipe";
      expect(wire.tools?.map((t) => t.function.name)).toEqual(
        generates && tools ? ["read_entry", "search_archive"] : undefined,
      );
      expect(fingerprint(wire.messages), route).toBe(hashes[route]);
      if (generates && tools) {
        expect(fingerprint(wire.tools)).toBe(
          "2431e5699e620f512ad86cc15c5eed32a049c8c47c845053df6db8e867976775",
        );
      }
      const after = detail();
      const [greeting, user, leaf] = after.ancestry;
      expect(after.ancestry.map((n) => n.content)).toEqual([
        "Welcome.", "Hello.", generates ? replies[index] : "siblingtail",
      ]);
      expect(user?.parentId).toBe(greeting?.id);
      expect(leaf).toMatchObject({
        id: after.session.activeLeafId, parentId: user?.id, role: "assistant",
        siblingCount: route === "turns" ? 1 : 2, version: generates ? 1 : 2,
        metadata: {
          thinking: generates ? "note" : "note\n\nnote",
          promptTokens: 40, completionTokens: 8, finishReason: "stop",
          wirePrefixHash: generates && tools
            ? "5e8c3942735046ce6187b6523ba3309a654e708ad3a905cc713bca0a2af40c26"
            : "50680c6e6d317703f2efe90ee6559cd509d65fa4efeda42b91a61e87b7a43f16",
        },
      });
      if (route === "swipe") {
        expect(leaf?.id).not.toBe(before.session.activeLeafId);
        expect(leaf?.siblingIds).toContain(before.session.activeLeafId);
      }
      if (route === "continue") expect(leaf?.id).toBe(before.session.activeLeafId);
      if (route === "impersonate") expect(after).toEqual(before);
      const meta = frames[0];
      if (meta?.type !== "meta") throw new Error("Expected stream metadata");
      const assistantNodeId = route === "impersonate" ? "draft" : leaf?.id;
      expect(frames).toEqual([
        {
          type: "meta", turnId: expect.stringMatching(/^turn_/), serverNowMs: now,
          userNodeId: generates ? user?.id : null,
          assistantNodeId: generates ? `pending_${meta.turnId}` : assistantNodeId,
        },
        { type: "thinking_delta", delta: "note" },
        { type: "delta", delta: replies[index] },
        {
          type: "done", assistantNodeId, serverNowMs: now, finishReason: "stop",
          promptTokens: 40, completionTokens: 8,
        },
      ]);
      expect(runtime.turnRunner.isSessionActive(session.id)).toBe(false);
    }
    const invalid = await post("continue", { targetNodeId: detail().ancestry[1]!.id });
    expect(invalid.status).toBe(400);
    expect(v.parse(ApiErrorEnvelopeSchema, await invalid.json()).error.code).toBe("VALIDATION_FAILED");
    expect(requests).toHaveLength(4);

    fail = true;
    for (const route of routes) {
      const before = detail();
      const res = await post(route, route === "turns" ? { content: "Rollback." } : {});
      expect(res.status).toBe(200);
      const { frames } = parseSseTranscript(await res.text());
      expect(frames.map((f) => f.type)).toEqual(["meta", "error"]);
      expect(frames.at(-1)).toEqual({
        type: "error", code: "UPSTREAM_STREAM_ERROR", message: expect.any(String),
        requestId: res.headers.get("X-Request-Id"),
        ...(route === "turns" ? { userNodeRolledBack: true } : {}),
      });
      expect(detail().ancestry).toEqual(before.ancestry);
      expect(detail().session.messageCount).toBe(before.session.messageCount);
      expect(runtime.turnRunner.isSessionActive(session.id)).toBe(false);
    }
    expect(requests).toHaveLength(8);
  } finally {
    await runtime.shutdown();
  }
});

it.each(routes)("%s: a targeted stop during compilation releases the lock without committing", async (route) => {
  const runtime = createServerRuntime({
    devMode: true,
    promptCompiler: async ({ signal }) => {
      if (!signal) throw new Error("Expected a cancellable compilation");
      if (!signal.aborted) await once(signal, "abort");
      throw signal.reason;
    },
  });
  try {
    const { db, app } = runtime;
    const character = createCharacter({ db }, v.parse(CreateCharacterInputSchema, {
      name: "Mira", firstMes: "Welcome.",
    }));
    const { session } = createSession(db, {
      characterId: character.id, title: "Stop", greetingIndex: 0,
    });
    const before = getSessionDetail(db, session.id);
    const post = sessionPost(app, session.id);
    const res = await post(route, route === "turns" ? { content: "Hello." } : {});
    expect(res.status).toBe(200);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    const { frames } = parseSseTranscript((await reader.read()).value ?? "");
    const meta = frames[0];
    if (meta?.type !== "meta") throw new Error("Expected stream metadata");
    const conflict = await post("turns", { content: "Concurrent" });
    expect(conflict.status).toBe(409);
    expect(v.parse(ApiErrorEnvelopeSchema, await conflict.json()).error.code).toBe("SESSION_STREAM_ACTIVE");
    expect(await (await post("stop", { turnId: "old" })).json()).toMatchObject({ stopped: false });
    expect(await (await post("stop", { turnId: meta.turnId })).json()).toMatchObject({ stopped: true });
    let remaining = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      remaining += value;
    }
    reader.releaseLock();
    const tail = parseSseTranscript(remaining);
    expect(tail.frames).toEqual([{
      type: "done", assistantNodeId: "", promptTokens: null, completionTokens: null, serverNowMs: now,
      ...(route === "turns" || route === "swipe" ? { finishReason: "aborted" } : {}),
      ...(route === "turns" ? { userNodeRolledBack: true } : {}),
    }]);
    const after = getSessionDetail(db, session.id);
    expect(after.ancestry).toEqual(before.ancestry);
    expect(after.session.messageCount).toBe(before.session.messageCount);
    expect(runtime.turnRunner.isSessionActive(session.id)).toBe(false);
  } finally {
    await runtime.shutdown();
  }
});
