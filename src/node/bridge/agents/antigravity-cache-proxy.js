import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { promisify } from "node:util";
import { createGunzip, createInflate, createBrotliDecompress, gunzip, inflate, brotliDecompress } from "node:zlib";
import { createInterface } from "node:readline";
import { generate } from "selfsigned";
import { forwardingHeaders } from "./provider-proxy.js";

const GENERATION_HOSTS = new Set(["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"]);
const DECODERS = new Map([["gzip", promisify(gunzip)], ["deflate", promisify(inflate)], ["br", promisify(brotliDecompress)]]);
const STREAM_DECODERS = new Map([["gzip", createGunzip], ["deflate", createInflate], ["br", createBrotliDecompress]]);

function diagnostic(log, ...args) {
  try { log?.(...args); } catch {}
}

function bypassProxy(host, port, env) {
  return String(env.NO_PROXY || env.no_proxy || "").split(/[\s,]+/).some((entry) => {
    if (!entry) return false;
    if (entry === "*") return true;
    if (entry.includes("/")) {
      const [address, bits] = entry.split("/");
      const family = net.isIP(address);
      if (!family || net.isIP(host) !== family) return false;
      try {
        const block = new net.BlockList();
        block.addSubnet(address, Number(bits), family === 6 ? "ipv6" : "ipv4");
        return block.check(host, family === 6 ? "ipv6" : "ipv4");
      } catch { return false; }
    }
    const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(entry);
    if (!match || match[2] && Number(match[2]) !== port) return false;
    const name = match[1].toLowerCase().replace(/^\*?\./, "").replace(/^\[|\]$/g, "");
    return host === name || host.endsWith("." + name);
  });
}

async function generationBody(req, headers, log) {
  if (req.method !== "POST" || !/^\/v1internal:(?:streamGenerateContent|generateContent)(?:\?|$)/.test(req.url)) return;
  const encoding = String(headers["content-encoding"] || "identity").toLowerCase();
  const decode = DECODERS.get(encoding);
  if (encoding !== "identity" && !decode) return;
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks);
  let bytes;
  try {
    bytes = decode ? await decode(raw) : raw;
  } catch (error) {
    diagnostic(log, "[antigravity] request body decode failed", { encoding, message: error?.message });
    return { payload: raw };
  }
  let body;
  try { body = JSON.parse(bytes.toString("utf8")); }
  catch (error) {
    diagnostic(log, "[antigravity] request body is not JSON", { message: error?.message });
    return { payload: raw };
  }
  const id = body?.request?.labels?.cascade_id;
  const part = body?.request?.systemInstruction?.parts?.[0];
  if (typeof part?.text !== "string") return { payload: raw, id };
  // Only the CLI's final built-in context block; never article/user/tool text.
  const text = part.text.replace(/(<user_information>\r?\n)([\s\S]*?)(<\/user_information>\s*)$/, (_all, open, context, close) =>
    open + context.replace(/^(?:Conversation ID|Artifact Directory Path):[^\r\n]*(?:\r?\n|$)/gm, "") + close);
  if (text === part.text) return { payload: raw, id };
  part.text = text;
  delete headers["content-encoding"];
  return { payload: Buffer.from(JSON.stringify(body)), id };
}

/**
 * Observe one upstream generation response without consuming or changing its
 * bytes. Unknown response shapes are diagnostic only and never fail the
 * request. The result is used solely to reject a mixed partial/retry answer.
 */
function responseTelemetry(response, log) {
  const result = {
    complete: false,
    aborted: false,
    visibleText: false,
    partialFrame: false,
    malformedFrame: false,
    finishReason: false,
  };
  let buffer = "";
  let settled = false;
  const inspect = (chunk) => {
    buffer += Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk || "");
    const frames = buffer.split(/\r?\n\r?\n/);
    buffer = frames.pop() || "";
    for (const frame of frames) {
      const data = frame.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      let event;
      try { event = JSON.parse(data); }
      catch (error) {
        result.malformedFrame = true;
        diagnostic(log, "[antigravity] upstream response frame is not JSON", { message: error?.message });
        continue;
      }
      try {
        for (const candidate of event.response?.candidates || []) {
          if (candidate?.finishReason) result.finishReason = true;
          for (const part of candidate.content?.parts || []) {
            if (typeof part?.text === "string" && part.text.trim() && part.thought !== true) result.visibleText = true;
          }
        }
      } catch (error) {
        result.malformedFrame = true;
        diagnostic(log, "[antigravity] upstream response shape could not be inspected", { message: error?.message });
      }
    }
  };
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  const settle = (event, error) => {
    if (settled) return;
    settled = true;
    if (buffer.trim()) {
      result.partialFrame = true;
      diagnostic(log, "[antigravity] upstream response ended with an incomplete frame", { event });
    }
    if (event === "end") result.complete = true;
    if (event === "aborted") result.aborted = true;
    if (error) diagnostic(log, "[antigravity] upstream response stream error", { event, message: error?.message });
    resolve(result);
  };
  response.on("data", inspect);
  response.once("end", () => settle("end"));
  response.once("aborted", () => settle("aborted"));
  response.once("error", (error) => settle("error", error));
  response.once("close", () => {
    if (!settled && !result.complete && !result.aborted) settle("close");
  });
  return promise;
}

/** Gemini sends cumulative usage within a single HTTP response. Keep the last snapshot. */
function responseUsage(response) {
  const encoding = response.headers["content-encoding"];
  const decode = STREAM_DECODERS.get(encoding);
  if (encoding && encoding !== "identity" && !decode) return Promise.resolve(undefined);
  const decoded = decode ? response.pipe(decode()) : response;
  return new Promise((resolve) => {
    let usage;
    const lines = createInterface({ input: decoded, crlfDelay: Infinity });
    lines.on("line", (line) => {
      const json = (line.startsWith("data:") ? line.slice(5) : line).trim();
      if (!json.startsWith("{")) return;
      try {
        const event = JSON.parse(json);
        const metadata = event.response?.usageMetadata ?? event.usageMetadata;
        if (metadata) usage = { ...usage, ...metadata };
      } catch {}
    });
    const fail = () => { resolve(undefined); lines.close(); if (decode) decoded.destroy(); };
    response.once("error", fail);
    response.once("aborted", fail);
    decoded.once("error", fail);
    lines.once("close", () => resolve(usage && {
      inputTokens: Number(usage.promptTokenCount) || 0,
      cachedInputTokens: Number(usage.cachedContentTokenCount) || 0,
      outputTokens: (Number(usage.candidatesTokenCount) || 0) + (Number(usage.thoughtsTokenCount) || 0),
    }));
  });
}

/** HTTPS interception trusted only by the spawned agy front process and its workers. */
export async function createAntigravityCacheProxy({ env = process.env, onUsage = (_id, _usage) => {}, onResponse = (_id, _response) => {}, log = (..._args) => {} } = {}) {
  const pems = await generate([{ name: "commonName", value: "Rabbithole Antigravity" }], {
    keySize: 2048, algorithm: "sha256", days: 36_525,
    extensions: [
      { name: "basicConstraints", cA: true, critical: true },
      { name: "keyUsage", digitalSignature: true, keyCertSign: true, critical: true },
      { name: "extKeyUsage", serverAuth: true },
      { name: "subjectAltName", altNames: [...GENERATION_HOSTS].map((value) => ({ type: 2, value })) },
    ],
  });
  const originalCa = env.AGY_CA_CERT ? await fs.readFile(env.AGY_CA_CERT, "utf8") : "";
  const ca = originalCa ? [...tls.rootCertificates, originalCa] : undefined;
  const context = tls.createSecureContext({ key: pems.private, cert: pems.cert });
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-agy-ca-"));
  const caPath = path.join(directory, "ca.pem");
  const sockets = new Set();
  const requests = new Set();
  const destinations = new WeakMap();
  let closed = false;
  let closing;
  const track = (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
    if (closed) socket.destroy();
    return socket;
  };
  const trackRequest = (request) => {
    requests.add(request);
    request.once("close", () => requests.delete(request));
    return request;
  };
  const tunnel = (host, port) => new Promise((resolve, reject) => {
    if (closed) return reject(new Error("Antigravity transport is closed."));
    const upstream = bypassProxy(host, port, env) ? "" : env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy;
    if (!upstream) {
      const socket = track(net.connect({ host, port }, () => { socket.setTimeout(0); resolve(socket); }));
      socket.setTimeout(15_000, () => socket.destroy(new Error("Antigravity connection timed out.")));
      socket.once("error", reject);
      return;
    }
    let proxy;
    try {
      proxy = new URL(upstream);
      if (!["http:", "https:"].includes(proxy.protocol)) throw new Error();
    } catch { return reject(new Error("Antigravity requires an HTTP(S) upstream proxy.")); }
    const authority = `${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`;
    const headers = { host: authority };
    if (proxy.username || proxy.password) headers["proxy-authorization"] = "Basic "
      + Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64");
    const request = trackRequest((proxy.protocol === "https:" ? https : http).request({
      hostname: proxy.hostname, port: proxy.port || undefined, method: "CONNECT", path: authority, headers, ca, agent: false,
    }));
    request.on("socket", track);
    request.once("error", reject);
    request.setTimeout(15_000, () => request.destroy(new Error("Antigravity proxy connection timed out.")));
    request.once("connect", (response, socket, head) => {
      if (response.statusCode !== 200) { socket.destroy(); reject(new Error("Antigravity upstream proxy refused the connection.")); return; }
      socket.setTimeout(0);
      if (head.length) socket.unshift(head);
      resolve(track(socket));
    });
    request.end();
  });
  const inner = http.createServer(async (req, res) => {
    let request;
    res.once("close", () => request?.destroy());
    req.on("error", () => request?.destroy());
    try {
      const host = destinations.get(req.socket);
      if (closed || !host || req.headers.origin !== undefined || req.headers.host !== host && req.headers.host !== `${host}:443`
        || !req.url?.startsWith("/") || req.url.startsWith("//")) { res.writeHead(403).end(); req.resume(); return; }
      const headers = forwardingHeaders(req.headers);
      const generation = await generationBody(req, headers, log);
      const body = generation?.payload;
      if (body) headers["content-length"] = String(body.length);
      if (closed || res.destroyed) return;
      const socket = await tunnel(host, 443);
      if (closed || res.destroyed) { socket.destroy(); return; }
      const agent = new https.Agent({ keepAlive: false });
      agent.createConnection = (_options, callback) => {
        const failed = (error) => callback(error, undefined);
        const secured = track(tls.connect({ socket, servername: host, ca, ALPNProtocols: ["http/1.1"] }, () => {
          secured.removeListener("error", failed);
          secured.setTimeout(0); callback(null, secured);
        }));
        secured.setTimeout(15_000, () => secured.destroy(new Error("Antigravity TLS handshake timed out.")));
        secured.once("error", failed);
        return undefined;
      };
      request = trackRequest(https.request({ hostname: host, path: req.url, method: req.method, headers, agent }, (response) => {
        response.on("error", () => res.destroy());
        if (generation?.id && response.statusCode === 200) {
          const telemetry = responseTelemetry(response, log);
          try { onResponse(generation.id, telemetry); }
          catch (error) { diagnostic(log, "[antigravity] response telemetry callback failed", { message: error?.message }); }
          try { onUsage(generation.id, responseUsage(response)); }
          catch (error) { diagnostic(log, "[antigravity] response usage callback failed", { message: error?.message }); }
        }
        res.writeHead(response.statusCode, forwardingHeaders(response.headers)); response.pipe(res);
      }));
      request.once("close", () => agent.destroy());
      request.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
      if (body) request.end(body); else req.pipe(request);
    } catch {
      if (!res.destroyed) { if (!res.headersSent) res.writeHead(502); res.end(); }
      req.resume();
    }
  });
  inner.on("clientError", (_error, socket) => socket.destroy());
  const password = randomBytes(32).toString("hex");
  const authorization = "Basic " + Buffer.from(`rabbithole:${password}`).toString("base64");
  const server = http.createServer((req, res) => { req.resume(); res.writeHead(403).end(); });
  server.on("connection", track);
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("connect", async (req, socket, head) => {
    const deny = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    if (closed || req.headers.origin !== undefined || req.headers["proxy-authorization"] !== authorization) { deny("403 Forbidden"); return; }
    let target;
    try {
      target = new URL(`https://${req.url}`);
      if (target.username || target.password || target.pathname !== "/" || target.search || target.hash) throw new Error();
    } catch { deny("400 Bad Request"); return; }
    const host = target.hostname.replace(/^\[|\]$/g, "");
    const port = Number(target.port || 443);
    if (GENERATION_HOSTS.has(host) && port === 443) {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.unshift(head);
      const secured = track(new tls.TLSSocket(socket, { isServer: true, secureContext: context, ALPNProtocols: ["http/1.1"] }));
      destinations.set(secured, host); inner.emit("connection", secured);
    } else {
      let upstream;
      socket.once("close", () => upstream?.destroy());
      try {
        upstream = await tunnel(host, port);
        if (closed || socket.destroyed) { upstream.destroy(); return; }
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.length) upstream.write(head);
        upstream.on("error", () => socket.destroy());
        upstream.once("close", () => socket.destroy());
        upstream.pipe(socket); socket.pipe(upstream);
      } catch { if (!socket.destroyed) deny("502 Bad Gateway"); }
    }
  });
  try {
    await fs.writeFile(caPath, originalCa + "\n" + pems.cert, { mode: 0o600 });
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.removeListener("error", reject); resolve(undefined); });
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Antigravity transport failed to bind.");
    const endpoint = `http://rabbithole:${password}@127.0.0.1:${address.port}`;
    return {
      env: { ...env, HTTPS_PROXY: endpoint, https_proxy: endpoint, HTTP_PROXY: endpoint, http_proxy: endpoint,
        NO_PROXY: "", no_proxy: "", AGY_CA_CERT: caPath },
      close() {
        if (!closing) {
          closed = true;
          for (const request of requests) request.destroy();
          for (const socket of sockets) socket.destroy();
          closing = new Promise((resolve) => server.close(() => resolve(undefined)))
            .finally(() => fs.rm(directory, { recursive: true, force: true }));
        }
        return closing;
      },
    };
  } catch (error) {
    server.close();
    await fs.rm(directory, { recursive: true, force: true });
    throw error;
  }
}
