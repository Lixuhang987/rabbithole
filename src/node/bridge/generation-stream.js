const HEARTBEAT_MS = 15_000;
const RESULT_TTL_MS = 10 * 60_000;
const MAX_RETAINED_ATTEMPTS = 32;

export const GENERATION_ATTEMPT_ID = /^[a-f0-9]{32}$/;

const eventFrame = (event) => `data: ${JSON.stringify(event)}\n\n`;

function startStream(res) {
  if (res.headersSent) return;
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders();
}

/** Stop writing to closed HTTP responses without interrupting the native turn. */
function watchResponse(res, onDisconnect) {
  const socket = res.socket;
  let socketError;
  const recordError = (error) => {
    if (/^[A-Z][A-Z0-9_]{0,39}$/.test(error?.code)) socketError = error.code;
  };
  const heartbeat = setInterval(() => {
    if (res.headersSent && !res.destroyed && !res.writableEnded) res.write(":heartbeat\n\n");
  }, HEARTBEAT_MS);
  heartbeat.unref();
  const cleanup = () => {
    clearInterval(heartbeat);
    socket?.off("error", recordError);
    res.off("close", close);
  };
  const close = () => {
    cleanup();
    res.off("finish", cleanup);
    if (!res.writableFinished) onDisconnect(socketError);
  };
  socket?.on("error", recordError);
  res.once("finish", cleanup);
  res.once("close", close);
}

export class GenerationStream {
  constructor({ id, backend, res, retain, log }) {
    this.id = id;
    this.backend = backend;
    this.response = res.destroyed ? null : res;
    this.retain = retain;
    this.log = log;
    this.startedAt = Date.now();
    this.controller = new AbortController();
    this.chunks = [];
    this.session = null;
    this.result = null;
    this.waiters = new Set();
    this.eventCount = 0;
    this.done = false;
    this.detached = res.destroyed;
    this.report("started");
    const detach = (socketError) => {
      this.response = null;
      this.detached = true;
      this.report("stream_disconnected", { socketError, done: this.done });
    };
    if (res.destroyed) detach(undefined);
    else watchResponse(res, detach);
  }

  report(event, details = {}) {
    this.log?.("[generation]", {
      event, attemptId: this.id, backend: this.backend, elapsedMs: Date.now() - this.startedAt,
      events: this.eventCount, ...details,
    });
  }

  publish(value) {
    this.eventCount += 1;
    if (this.retain && value.type === "text") this.chunks.push(value.delta);
    if (this.retain && value.type === "session") this.session = value.session;
    const res = this.response;
    if (!res || res.destroyed || res.writableEnded) return;
    startStream(res);
    res.write(eventFrame(value));
  }

  finish(value) {
    this.publish(value);
    if (this.retain) {
      this.result = value.type === "completed"
        ? { ...value, type: "synchronized", markdown: this.chunks.join("") }
        : value;
      this.chunks.length = 0;
    }
    this.done = true;
    this.report(value.type === "completed" ? "completed" : "failed", {
      detached: this.detached, ...(value.code ? { code: value.code } : {}),
    });
    if (this.response && !this.response.destroyed && !this.response.writableEnded) this.response.end();
    this.response = null;
    for (const deliver of this.waiters) deliver();
    this.waiters.clear();
  }

  synchronize(res, reason) {
    if (res.destroyed) return;
    this.report(this.done ? "sync_requested" : "sync_waiting", { reason });
    const deliver = () => {
      if (res.destroyed) return;
      if (this.result.type === "error" && this.session) {
        res.write(eventFrame({ type: "session", session: this.session }));
      }
      res.end(eventFrame(this.result));
    };
    watchResponse(res, (socketError) => {
      this.waiters.delete(deliver);
      this.report("sync_disconnected", { socketError });
    });
    res.once("finish", () => this.report("sync_sent", { result: this.result.type, textLength: this.result.markdown?.length }));
    startStream(res);
    if (this.done) deliver();
    else this.waiters.add(deliver);
  }
}

/** Recent results and cancellation markers are scoped to this Bridge process. */
export class RecentGenerationAttempts {
  constructor() {
    this.entries = new Map();
  }

  get(id) { return this.entries.get(id)?.attempt; }
  has(id) { return this.entries.has(id); }

  remember(id, attempt) {
    this.delete(id);
    const timer = setTimeout(() => this.delete(id), RESULT_TTL_MS);
    timer.unref();
    this.entries.set(id, { attempt, timer });
    if (this.entries.size > MAX_RETAINED_ATTEMPTS) this.delete(this.entries.keys().next().value);
  }

  delete(id) {
    const entry = this.entries.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    this.entries.delete(id);
  }

  clear() {
    for (const id of this.entries.keys()) this.delete(id);
  }
}
