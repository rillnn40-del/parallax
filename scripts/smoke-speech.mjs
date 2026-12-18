import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

function fixtureWave() {
  const wave = Buffer.alloc(1644);
  wave.write("RIFF");
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(1, 22);
  wave.writeUInt32LE(8000, 24);
  wave.writeUInt32LE(16000, 28);
  wave.writeUInt16LE(2, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  return wave;
}

// For an isolated, disposable Parallax instance only. Never contacts an external provider.
export async function smokeSpeech(baseUrl, synthesize = fixtureWave) {
  const input = "你好，今晚的星光很明亮。";
  let calls = 0;
  let failure;
  const gateway = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/v1/audio/speech");
      assert.equal(req.method, "POST");
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      assert.equal(payload.input, input);
      assert.equal(payload.voice, "huihui");
      assert.equal(payload.speed, 1);
      assert.equal(payload.model, "local-voice");
      calls++;
      const bytes = await synthesize(payload);
      res.writeHead(200, { "Content-Type": "audio/wav" }).end(bytes);
    } catch (err) {
      failure = err;
      res.writeHead(400).end();
    }
  });
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  async function api(path, body, method = body ? "POST" : "GET") {
    const res = await fetch(baseUrl + "/api/" + path, {
      method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error("Speech smoke HTTP " + res.status + " at " + path);
    return res.json();
  }
  try {
    const provider = await api("providers", {
      name: "本地试听", kind: "openai-compatible", baseUrl: "http://127.0.0.1:" + gateway.address().port + "/v1",
    });
    await api("providers/slots/tts", { providerId: provider.id, modelId: "local-voice" }, "PUT");
    const character = await api("characters", { name: "观星者", firstMes: "你好，今晚的[[ref:1|星光]]很明亮。" });
    await api("characters/" + character.id + "/speech",
      { voice: "huihui", speed: 1, auto: false, range: "full", expectedVersion: 0 }, "PUT");
    const { session, ancestry } = await api("sessions", { characterId: character.id, greetingIndex: 0 });
    const path = "media/jobs/speech";
    const submit = () => api(path, { kind: "message", sessionId: session.id, nodeId: ancestry[0].id,
      version: ancestry[0].version, range: "full", requestId: randomUUID().replaceAll("-", ""), confirmed: true });
    let job = await submit();
    const url = path + "/" + job.id;
    const scope = "?sessionId=" + session.id;
    for (let i = 0; i < 150 && job.status === "running"; i++) {
      await delay(100);
      job = await api(url + scope);
    }
    if (failure) throw failure;
    assert.equal(job.status, "succeeded", job.error);
    const replay = await submit();
    assert.equal(replay.cached, true);
    assert.equal(replay.id, job.id);
    assert.equal(calls, 1);
    const response = await fetch(baseUrl + "/api/" + url + "/audio" + scope);
    assert.equal(response.headers.get("content-type"), "audio/wav");
    const audio = Buffer.from(await response.arrayBuffer());
    assert.equal(audio.toString("ascii", 0, 4), "RIFF");
    assert.ok(audio.length > 44);
    return { audio, sessionId: session.id };
  } finally {
    gateway.close();
    gateway.closeAllConnections();
  }
}
