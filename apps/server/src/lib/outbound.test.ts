import { expect, it, vi } from "vitest";
import { dispatchOutboundHttpRequest } from "./outbound.ts";

it("dispatches the validated URL snapshot even if a caller mutates its URL during DNS", async () => {
  const input = new URL("https://original.example/path");
  const send = vi.fn(async (_target: string | URL) => new Response());
  await dispatchOutboundHttpRequest({ input, fetchImpl: send, lookupFn: async () => {
    input.hostname = "changed.example";
    return [{ address: "93.184.216.34", family: 4 }];
  } });
  expect(String(send.mock.calls[0]?.[0])).toBe("https://original.example/path");
});

it("checks Request targets before dispatch, including injected transports", async () => {
  const send = vi.fn(async () => new Response());
  await expect(dispatchOutboundHttpRequest({ input: new Request("https://fixture.example/path"), fetchImpl: send,
    lookupFn: async () => [{ address: "169.254.169.254", family: 4 }] })).rejects.toMatchObject({ code: "OUTBOUND_URL_BLOCKED" });
  expect(send).not.toHaveBeenCalled();
});
