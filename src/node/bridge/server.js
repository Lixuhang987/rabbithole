import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";

import { CodexBackend } from "./agents/codex.js";
import { CopilotBackend } from "./agents/copilot.js";
import { ClaudeBackend } from "./agents/claude.js";
import { OpenCodeBackend } from "./agents/opencode.js";
import { AntigravityBackend } from "./agents/antigravity.js";
import { normalizeBackendConversation, sameBackendConversation } from "../../core/conversation.js";
import { DOCUMENT_IMAGE_IMPORT_ROUTE } from "../../core/document-image-path.js";
import { GENERATION_SYSTEM_PROMPT_V1 } from "../../core/prompts/generation-v1.js";
import { documentImageDirectory } from "../shared/document-images.js";
import { MAX_IMPORT_REQUEST_BYTES, saveDocumentImageImport } from "./document-image-import.js";
import { applyCors, isAllowedOrigin } from "./cors.js";
import { openEventStream } from "./events.js";
import {
  BridgeError,
  bridgeError,
  errorBody,
} from "./errors.js";
import { GENERATION_ATTEMPT_ID, GenerationStream, RecentGenerationAttempts } from "./generation-stream.js";
import { generationRequest } from "./input.js";
import { BridgeStateStore } from "./state.js";
import { bridgeDirectory, readOrCreateBridgeToken, tokenMatches } from "./token.js";
import { FsStore } from "./store/fs-store.js";
import { readBridgeConfig, bridgeConfigEnv, publicBridgeConfig, saveBridgeConfig } from "./config.js";
import { createAtlasBridgeHandler } from "./atlas.js";
import { handleStoreRequest } from "./store/http.js";
import {
  closeServerGracefully,
  parseRequestBody,
} from "../shared/http.js";
import { assertHttpRequest } from "../shared/http-guard.js";
import { errorCode, errorStatusCode } from "../shared/errno.js";
const HOST = "127.0.0.1";

function sendJson(res, statusCode, body) {
  if (res.writableEnded || res.destroyed) return;
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(json),
  });
  res.end(json);
}

function sendBridgeError(res, error) {
  const normalized = error instanceof BridgeError ? error : bridgeError(error);
  if (normalized.code === "unauthorized") {
    sendJson(res, 401, { error: { code: "unauthorized" } });
    return;
  }
  const payload = errorBody(normalized);
  sendJson(res, payload.statusCode, payload.body);
}

function isJsonContentType(value) {
  return /^application\/json(?:\s*;|$)/i.test(String(value || ""));
}

/** @param {unknown} error */
function requestError(error) {
  if (error instanceof BridgeError) return error;
  const statusCode = errorStatusCode(error);
  if (statusCode !== undefined) {
    return new BridgeError(error instanceof Error ? error.message : String(error), "turn_failed", statusCode);
  }
  return bridgeError(error);
}

/** @param {{port?: number, env?: NodeJS.ProcessEnv, version?: string, logger?: {log?: (...args: any[]) => void, warn?: (...args: any[]) => void}, newToken?: boolean, stateRefreshMs?: number, onRestart?: () => void}} [options] */
export async function createBridge({
  port = 41414,
  env = process.env,
  version = "0.0.0",
  logger,
  newToken = false,
  stateRefreshMs,
  onRestart,
} = {}) {
  const { token, created: tokenCreated } = await readOrCreateBridgeToken({
    env,
    regenerate: newToken,
  });
  const rabbitholeDir = bridgeDirectory(env);
  const store = new FsStore({ directory: rabbitholeDir });
  const config = await readBridgeConfig(env);
  const codexCwd = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-bridge-codex-"));
  await fs.chmod(codexCwd, 0o700);

  let codex;
  try {
    codex = await CodexBackend.create({
      env: bridgeConfigEnv(config, env),
      cwd: codexCwd,
      bridgeVersion: version,
    });
  } catch (error) {
    await Promise.allSettled([
      fs.rm(codexCwd, { recursive: true, force: true }),
    ]);
    throw error;
  }

  const state = new BridgeStateStore({
    version,
    backends: { codex,
      opencode: new OpenCodeBackend({ env: bridgeConfigEnv(config, env) }),
      copilot: new CopilotBackend({ env: bridgeConfigEnv(config, env) }),
      claude: new ClaudeBackend({ env: bridgeConfigEnv(config, env), allowLocalRead: config.claude?.allow_local_read === true }),
      antigravity: new AntigravityBackend({ env: bridgeConfigEnv(config, env) }) },
    logger,
    ...(stateRefreshMs ? { refreshMs: stateRefreshMs } : {}),
  });
  let actualPort = port;
  let closing = false;
  let restarting = false;
  const activeAttempts = new Map();
  const recentAttempts = new RecentGenerationAttempts();
  const handleAtlasRequest = createAtlasBridgeHandler({
    rabbitholeDir,
    store,
    backends: state.backends,
    env,
    sendJson,
  });
  const sessionTurns = new Map();

  function reserveSession(session) {
    const key = `${session.backend}/${session.scopeId}/${session.sessionId}`;
    const ready = sessionTurns.get(key) || Promise.resolve();
    let release = () => {};
    const finished = new Promise((resolve) => { release = () => resolve(undefined); });
    const tail = ready.then(() => finished);
    sessionTurns.set(key, tail);
    void tail.then(() => { if (sessionTurns.get(key) === tail) sessionTurns.delete(key); });
    return { ready, release };
  }

  async function requestRestart(res, beforeRestart = async () => {}) {
    if (closing) throw new BridgeError("Bridge is shutting down.", "bridge_restarting", 503);
    if (restarting) throw new BridgeError("Bridge is restarting. Try again shortly.", "bridge_restarting", 503);
    if (activeAttempts.size) {
      throw new BridgeError("Wait for current answers to finish, then restart the bridge.", "bridge_busy", 409);
    }
    if (!onRestart) throw new BridgeError("Start the bridge through the Rabbithole CLI to restart it.", "restart_unavailable", 503);
    restarting = true;
    try { await beforeRestart(); }
    catch (error) { restarting = false; throw error; }
    if (res.destroyed) { onRestart(); return; }
    // Flush the acknowledgement before closing HTTP and its state streams.
    res.once("finish", onRestart);
    sendJson(res, 200, { ok: true, instanceId: state.instanceId });
  }

  function assertAvailable() {
    if (closing || restarting) {
      throw new BridgeError("Bridge is restarting. Try again shortly.", "bridge_restarting", 503);
    }
  }

  async function models(backend = "codex") {
    assertAvailable();
    if (!Object.hasOwn(state.backends, backend)) throw new BridgeError("This backend is not implemented.", "backend_unavailable", 400);
    return state.backends[backend].listModels();
  }

  function handleGenerationResult(res, url, method, match) {
    const [, id, cancel] = match;
    if (!GENERATION_ATTEMPT_ID.test(id)) throw new BridgeError("Invalid generation attempt ID.", "input_invalid", 400);
    const active = activeAttempts.get(id);
    if (method === "POST" && cancel) {
      if (active) {
        active.report("cancel_requested");
        active.controller.abort(new BridgeError("Generation was stopped.", "abort", 409));
      } else if (!recentAttempts.has(id)) {
        recentAttempts.remember(id, null);
        logger?.log?.("[generation]", { event: "cancel_requested", attemptId: id, pendingRegistration: true });
      }
      res.writeHead(204).end();
      return;
    }
    if (method !== "GET" || cancel) throw new BridgeError("Route not found.", "turn_failed", 404);
    const suppliedReason = url.searchParams.get("reason");
    const reason = ["network", "eof", "truncated"].includes(suppliedReason) ? suppliedReason : undefined;
    const attempt = active || recentAttempts.get(id);
    if (!attempt?.retain) {
      logger?.log?.("[generation]", { event: "sync_unavailable", attemptId: id, reason });
      throw new BridgeError("The Bridge no longer has this generation result.", "conversation_unavailable", 404);
    }
    attempt.synchronize(res, reason);
  }

  async function handleGenerate(res, body) {
    assertAvailable();
    const generation = generationRequest(body);
    const id = generation.attemptId || randomBytes(16).toString("hex");
    if (activeAttempts.has(id) || recentAttempts.has(id)) {
      throw new BridgeError("This generation attempt has already been registered.", "conversation_invalid", 409);
    }
    const attempt = new GenerationStream({
      id, backend: generation.backend, res, retain: Boolean(generation.attemptId), log: logger?.log,
    });
    activeAttempts.set(id, attempt);
    const { signal } = attempt.controller;
    let reservation;
    let openedSession;

    try {
      const backend = state.backends[generation.backend];
      const catalog = await backend.listModels();
      signal.throwIfAborted();
      const modelEntry = catalog.find((entry) => entry.id === generation.model);
      if (!modelEntry) throw new BridgeError(`Unknown model "${generation.model}".`, "model_unknown", 400);
      if (generation.input.some((part) => part.type === "image") && modelEntry.images !== true) {
        throw new BridgeError(`Model "${generation.model}" cannot accept images.`, "model_no_images", 400);
      }
      const effort = generation.reasoning || modelEntry.reasoning.default;
      if (!modelEntry.reasoning.options.includes(effort)) {
        throw new BridgeError("Unsupported reasoning effort.", "input_invalid", 400);
      }
      if (generation.resumeSession) {
        // A Stop request may have disconnected before native interruption and cleanup finish.
        reservation = reserveSession(generation.resumeSession);
        await reservation.ready;
      }
      const cwd = generation.holeId ? await store.workspaceForHole(generation.holeId) : undefined;
      signal.throwIfAborted();
      const result = await backend.generate({
        model: generation.model,
        modelImages: modelEntry.images === true,
        input: generation.input,
        cwd,
        articlePrefix: generation.articlePrefix,
        instructions: GENERATION_SYSTEM_PROMPT_V1,
        sourceSession: generation.sourceSession,
        resumeSession: generation.resumeSession,
        reasoningEffort: effort,
        signal,
        onSession(reference) {
          if (signal.aborted || openedSession) return;
          const session = normalizeBackendConversation(reference);
          if (!session || session.backend !== generation.backend
            || (generation.resumeSession && !sameBackendConversation(session, generation.resumeSession))) return;
          openedSession = session;
          reservation ||= reserveSession(session);
          attempt.publish({ type: "session", session });
          attempt.report("session_opened", { sessionId: session.sessionId });
        },
        onSearch(event) { if (!signal.aborted) attempt.publish({ type: "search", ...event }); },
        onDelta(delta) { if (delta && !signal.aborted) attempt.publish({ type: "text", delta }); },
      });
      signal.throwIfAborted();
      if (!result.session || result.finishReason === "length") {
        throw new BridgeError("The backend did not complete its session.", "conversation_incomplete", 500);
      }
      if ((openedSession && !sameBackendConversation(result.session, openedSession))
        || (generation.resumeSession && !sameBackendConversation(result.session, generation.resumeSession))) {
        throw new BridgeError("The backend returned a different session.", "conversation_invalid", 502);
      }
      attempt.finish({ type: "completed", session: result.session, ...(result.usage ? { usage: result.usage } : {}) });
    } catch (error) {
      const normalized = requestError(signal.aborted ? signal.reason : error);
      if (!res.headersSent) sendBridgeError(res, normalized);
      attempt.finish({ type: "error", ...errorBody(normalized).body.error });
    } finally {
      reservation?.release();
      activeAttempts.delete(id);
      if (generation.attemptId && !closing) recentAttempts.remember(id, attempt);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${HOST}:${actualPort}`);
      const allowedHosts = new Set([
        `${HOST}:${actualPort}`,
        `localhost:${actualPort}`,
      ]);
      const origin = req.headers.origin;
      const publicRoute = req.method === "OPTIONS"
        || (req.method === "GET" && url.pathname === "/bridge/ping");
      assertHttpRequest(req, {
        allowedHosts,
        isAllowedOrigin,
        requireOrigin: req.method === "OPTIONS",
        ...(publicRoute ? {} : { authorize: (authorization) => tokenMatches(token, authorization) }),
        error: (message, code, statusCode) => new BridgeError(message, code, statusCode),
      });

      // Browser preflights cannot carry the bearer value. The Origin gate is
      // therefore the terminal authorization for OPTIONS only.
      if (req.method === "OPTIONS") {
        applyCors(req, res);
        res.writeHead(204);
        res.end();
        return;
      }

      // Pre-pairing liveness probe. An unpaired page can't read any authed
      // response (401 carries no ACAO header, so it fails identically to
      // "no bridge"), yet the setup panel must know when the bridge comes up
      // to advance its instructions. This reveals only that a bridge is
      // listening — which a port scan shows anyway — behind the same
      // Host/Origin gates as everything else.
      if (req.method === "GET" && url.pathname === "/bridge/ping") {
        applyCors(req, res);
        sendJson(res, 200, { ok: true });
        return;
      }

      applyCors(req, res);

      if (url.pathname.startsWith("/bridge/store/")) {
        assertAvailable();
        await handleStoreRequest(req, res, url, store, sendJson);
        return;
      }
      if (url.pathname.startsWith("/bridge/atlas/")) {
        assertAvailable();
        await handleAtlasRequest(req, res, url);
        return;
      }
      const generationResult = /^\/bridge\/generate\/([^/]+)(\/cancel)?$/.exec(url.pathname);
      if (generationResult) {
        req.resume();
        handleGenerationResult(res, url, req.method, generationResult);
        return;
      }

      let body;
      if (req.method === "POST") {
        if (!isJsonContentType(req.headers["content-type"])) {
          throw new BridgeError(
            "Content-Type must be application/json.",
            "unsupported_media_type",
            415
          );
        }
        if (url.pathname === DOCUMENT_IMAGE_IMPORT_ROUTE) {
          assertAvailable();
          body = await parseRequestBody(req, { maxBytes: MAX_IMPORT_REQUEST_BYTES });
          assertAvailable();
          sendJson(res, 200, await saveDocumentImageImport(documentImageDirectory(env), body));
          return;
        }
        body = await parseRequestBody(req, { maxBytes: Infinity });
      }

      if (req.method === "GET" && url.pathname === "/bridge/events") {
        openEventStream(req, res, state);
      } else if (req.method === "GET" && url.pathname === "/bridge/models") {
        sendJson(res, 200, {
          models: await models(url.searchParams.get("backend") || "codex"),
        });
      } else if (req.method === "POST" && url.pathname === "/bridge/restart") {
        await requestRestart(res);
      } else if (req.method === "GET" && url.pathname === "/bridge/config") {
        assertAvailable();
        sendJson(res, 200, publicBridgeConfig(await readBridgeConfig(env), env));
      } else if (req.method === "POST" && url.pathname === "/bridge/config") {
        await requestRestart(res, () => saveBridgeConfig(env, body));
      } else if (req.method === "POST" && url.pathname === "/bridge/generate") {
        await handleGenerate(res, body);
      } else {
        sendJson(res, 404, {
          error: {
            code: "turn_failed",
            message: "Route not found.",
          },
        });
      }
    } catch (error) {
      if (!res.writableEnded) sendBridgeError(res, requestError(error));
    }
  });

  async function start() {
    try {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, HOST, () => {
          server.removeListener("error", reject);
          const address = server.address();
          if (!address || typeof address === "string") return reject(new Error("Bridge address unavailable"));
          actualPort = address.port;
          resolve();
        });
      });
    } catch (error) {
      await close();
      if (errorCode(error) === "EADDRINUSE") {
        throw new BridgeError(
          `Port ${port} is already in use.`,
          "turn_failed",
          500
        );
      }
      throw error;
    }
    codex.warmup();
    void state.refresh();
    return bridge;
  }

  async function close() {
    if (closing) return;
    closing = true;
    const stateClosed = state.close();
    const shutdownError = new BridgeError(
      "Rabbithole bridge is shutting down.",
      "turn_failed",
      503
    );
    for (const attempt of activeAttempts.values()) {
      attempt.report("bridge_shutdown");
      attempt.controller.abort(shutdownError);
    }
    recentAttempts.clear();
    await Promise.allSettled(Object.values(state.backends).map((backend) => backend.close()));
    await stateClosed;
    if (server.listening) {
      await new Promise((resolve) => closeServerGracefully(server, { onClosed: () => resolve(undefined) }));
    }
    await Promise.allSettled([
      fs.rm(codexCwd, { recursive: true, force: true }),
    ]);
  }

  const bridge = {
    start,
    close,
    refreshState: () => state.refresh(),
    get port() {
      return actualPort;
    },
    get url() {
      return `http://${HOST}:${actualPort}`;
    },
    token,
    tokenCreated,
  };
  return bridge;
}
