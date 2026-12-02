/** @protects Antigravity fork cache transport: precise system deletion, independent native identity, authenticated TLS, upstream routing, streaming and cleanup. */
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { gzipSync } from "node:zlib";
import test from "node:test";
import { generate } from "selfsigned";
import { createAntigravityCacheProxy } from "../../src/node/bridge/agents/antigravity-cache-proxy.js";

test("Antigravity removes dynamic system identity through private TLS while preserving native requests", { timeout: 30_000 }, async (t) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-agy-transport-"));
  const pems = await generate([{ name: "commonName", value: "daily-cloudcode-pa.googleapis.com" }], {
    keySize: 2048, algorithm: "sha256", extensions: [
      { name: "basicConstraints", cA: true },
      { name: "subjectAltName", altNames: [{ type: 2, value: "daily-cloudcode-pa.googleapis.com" }] },
    ],
  });
  const originalCa = path.join(directory, "original.pem");
  await fs.writeFile(originalCa, pems.cert);
  const captured = [];
  const usage = new Map();
  const telemetry = new Map();
  const diagnostics = [];
  const streamed = (id) => "data: 文\n\n" + `data: ${JSON.stringify({ response: { usageMetadata: {
    promptTokenCount: 110, cachedContentTokenCount: id === "child" ? 100 : 0, candidatesTokenCount: 7, thoughtsTokenCount: 3,
  } } })}\n\ndata: [DONE]\n\n`;
  let disconnected;
  const upstream = https.createServer({ key: pems.private, cert: pems.cert }, async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    captured.push({ url: req.url, headers: req.headers, raw, body: JSON.parse(raw.toString()) });
    if (req.url.includes("slow")) {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: first\n\n");
      res.on("close", () => disconnected?.());
    } else if (req.url.includes("error")) res.writeHead(429, { "Retry-After": "7" }).end("rate limited");
    else {
      res.writeHead(200, { "Content-Type": "text/event-stream", "X-Upstream": "kept" });
      res.end(streamed(JSON.parse(raw.toString()).request?.sessionId));
    }
  });
  upstream.listen(0, "127.0.0.1"); await once(upstream, "listening");
  const tunnels = [];
  const parent = http.createServer();
  parent.on("connect", (req, socket, head) => {
    tunnels.push({ target: req.url, auth: req.headers["proxy-authorization"] });
    const outgoing = net.connect(upstream.address().port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) outgoing.write(head);
      outgoing.pipe(socket); socket.pipe(outgoing);
    });
    socket.on("error", () => outgoing.destroy()); outgoing.on("error", () => socket.destroy());
    outgoing.on("close", () => socket.destroy());
    socket.on("close", () => outgoing.destroy());
  });
  parent.listen(0, "127.0.0.1"); await once(parent, "listening");
  const env = { HTTPS_PROXY: `http://user:pass@127.0.0.1:${parent.address().port}`, AGY_CA_CERT: originalCa };
  const proxy = await createAntigravityCacheProxy({ env,
    onUsage(id, result) { usage.set(id, result); },
    onResponse(id, result) { telemetry.set(id, result); },
    log(...args) { diagnostics.push(args); },
  });
  t.after(async () => {
    await proxy.close();
    upstream.closeAllConnections(); parent.closeAllConnections();
    await Promise.all([new Promise((r) => upstream.close(r)), new Promise((r) => parent.close(r))]);
    await fs.rm(directory, { recursive: true, force: true });
  });
  assert.equal(env.AGY_CA_CERT, originalCa);
  const ca = await fs.readFile(proxy.env.AGY_CA_CERT, "utf8");
  assert.ok(ca.includes(pems.cert.trim()));
  const endpoint = new URL(proxy.env.HTTPS_PROXY);
  const auth = "Basic " + Buffer.from(`${decodeURIComponent(endpoint.username)}:${decodeURIComponent(endpoint.password)}`).toString("base64");
  const connect = (headers = {}) => new Promise((resolve, reject) => {
    const request = http.request({ hostname: endpoint.hostname, port: endpoint.port, method: "CONNECT",
      path: "daily-cloudcode-pa.googleapis.com:443", headers });
    request.on("connect", (response, socket) => resolve({ response, socket }));
    request.on("error", reject); request.end();
  });
  for (const headers of [{}, { "Proxy-Authorization": auth, Origin: "https://example.com" }]) {
    const result = await connect(headers); assert.equal(result.response.statusCode, 403); result.socket.destroy();
  }
  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = (_options, callback) => {
    connect({ "Proxy-Authorization": auth }).then(({ response, socket }) => {
      assert.equal(response.statusCode, 200);
      const secured = tls.connect({ socket, servername: "daily-cloudcode-pa.googleapis.com", ca }, () => callback(null, secured));
      secured.on("error", callback);
    }, (error) => callback(error, undefined));
    return undefined;
  };
  t.after(() => agent.destroy());
  const post = (body, suffix = "?alt=sse", encoding = "", route = "/v1internal:streamGenerateContent") => new Promise((resolve, reject) => {
    const raw = Buffer.from(JSON.stringify(body));
    const payload = encoding === "gzip" ? gzipSync(raw) : raw;
    const request = https.request(`https://daily-cloudcode-pa.googleapis.com${route}${suffix}`, {
      agent, method: "POST", headers: { Authorization: "Bearer fixture", "Content-Type": "application/json",
        "Content-Length": String(payload.length), ...(encoding ? { "Content-Encoding": encoding } : {}) },
    }, resolve);
    request.on("error", reject); request.end(payload);
  });
  const read = async (response) => { let text = ""; for await (const chunk of response) text += chunk; return text; };
  const body = (id) => ({ requestId: `agent/${id}/request`, model: "gemini-3.8-flash-medium", request: {
    sessionId: id, labels: { cascade_id: id, root_cascade_id: id },
    systemInstruction: { role: "user", parts: [
      { text: `Static instructions\r\n<user_information>\r\nOS: mac\r\nConversation ID: ${id}\r\nArtifact Directory Path: /brain/${id}\r\n</user_information>\r\n` },
      { text: "User system content\nConversation ID: keep\nArtifact Directory Path: keep\n" },
    ] },
    contents: [{ role: "user", parts: [{ text: "文".repeat(1024 * 1024) + "\nConversation ID: keep\nArtifact Directory Path: keep" }] }],
    tools: [{ description: "Artifact Directory Path: keep" }],
  } });
  const responses = await Promise.all([post(body("root")), post(body("child"), "?alt=sse", "gzip")]);
  for (const [index, response] of responses.entries()) {
    assert.equal(response.headers["x-upstream"], "kept");
    assert.equal(await read(response), streamed(index ? "child" : "root"));
  }
  assert.deepEqual(await usage.get("root"), { inputTokens: 110, cachedInputTokens: 0, outputTokens: 10 });
  assert.deepEqual(await usage.get("child"), { inputTokens: 110, cachedInputTokens: 100, outputTokens: 10 });
  assert.equal((await telemetry.get("root")).complete, true);
  assert.equal((await telemetry.get("root")).malformedFrame, true);
  assert.equal((await telemetry.get("child")).aborted, false);
  assert.ok(diagnostics.some(([message]) => message.includes("response frame is not JSON")));
  for (const request of captured) {
    const expected = body(request.body.request.sessionId);
    expected.request.systemInstruction.parts[0].text = "Static instructions\r\n<user_information>\r\nOS: mac\r\n</user_information>\r\n";
    assert.deepEqual(request.body, expected);
    assert.equal(Number(request.headers["content-length"]), request.raw.length);
    assert.equal(request.headers.authorization, "Bearer fixture");
    assert.equal(request.url, "/v1internal:streamGenerateContent?alt=sse");
  }
  assert.equal(captured[0].body.request.systemInstruction.parts[0].text, captured[1].body.request.systemInstruction.parts[0].text);
  assert.notEqual(captured[0].body.request.sessionId, captured[1].body.request.sessionId);
  assert.ok(tunnels.every((x) => x.auth === "Basic " + Buffer.from("user:pass").toString("base64")));
  const untouched = body("other-endpoint");
  await read(await post(untouched, "", "", "/v1internal:fetchAvailableModels"));
  assert.deepEqual(captured.at(-1).body, untouched);
  const error = await post(body("error"), "?error=1");
  assert.equal(error.statusCode, 429); assert.equal(error.headers["retry-after"], "7"); assert.equal(await read(error), "rate limited");
  const slow = await post(body("slow"), "?slow=1"); await once(slow, "data");
  const aborted = new Promise((resolve) => { disconnected = resolve; }); slow.destroy(); await aborted;
  assert.equal((await telemetry.get("slow")).aborted, true);
  const shutdown = await post(body("shutdown"), "?slow=1"); await once(shutdown, "data");
  const stopped = new Promise((resolve) => { disconnected = resolve; });
  await proxy.close(); await stopped;
  await assert.rejects(fs.stat(proxy.env.AGY_CA_CERT), { code: "ENOENT" });
});
