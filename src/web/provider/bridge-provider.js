import { normalizeBackendConversation, sameBackendConversation } from '../../core/conversation.js';
import { selectedVisualSource } from '../../core/prompts/answering-v1.js';
import { ProviderError, normalizeProviderError } from './errors.js';
import { addressSpaceHint } from './network.js';
import { adaptTextGeneration } from './generation-events.js';

const RECOVERY_DELAYS_MS = [0, 1_000, 2_000, 4_000, 8_000, 15_000, 15_000, 15_000];

class BridgeStreamInterrupted extends ProviderError {
  constructor(error, reason) {
    const { message, code } = normalizeProviderError(error);
    super(message, { code });
    this.reason = reason;
  }
}

function networkStreamError(error, signal) {
  return signal?.aborted
    ? normalizeProviderError(error)
    : new BridgeStreamInterrupted(error, 'network');
}

function waitToSynchronize(delay, signal) {
  signal?.throwIfAborted();
  if (!delay) return;
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort);
      resolve(undefined);
    }, delay);
    signal?.addEventListener('abort', abort, { once: true });
  });
}

/** @param {any} settings @param {{holeId?: string}} [context] */
export function createProvider(settings, { holeId } = {}) {
  return new BridgeProvider({ backend: settings.backend, model: settings.model, reasoning: settings.reasoning,
    baseUrl: settings.base_url, token: settings.token, holeId });
}
export class BridgeProvider {
  /** @param {{backend?: string, model?: string, reasoning?: string, baseUrl?: string, token?: string, holeId?: string}} [options] */
  constructor({ backend = 'codex', model, reasoning = '', baseUrl, token, holeId } = {}) {
    this.backend = backend;
    this.model = model;
    this.reasoning = reasoning;
    this.baseUrl = String(baseUrl || '').replace(/\/+$/, '');
    this.token = token || '';
    this.holeId = holeId;
  }
  async *generate(input, signal, sourceSession = undefined, resumeSession = undefined) {
    signal?.throwIfAborted();
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    const attemptId = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
    const url = `${this.baseUrl}/bridge/generate`;
    const resultUrl = `${url}/${attemptId}`;
    const body = { attemptId, backend: this.backend, model: this.model, reasoning: this.reasoning,
      ...(this.holeId ? { holeId: this.holeId } : {}),
      ...(sourceSession ? { sourceSession } : {}), ...(resumeSession ? { resumeSession } : {}), input };
    const cancel = () => {
      void fetch(`${resultUrl}/cancel`, { method: 'POST', keepalive: true,
        headers: { Authorization: `Bearer ${this.token}` }, ...addressSpaceHint(resultUrl),
      }).then((response) => {
        if (!response.ok) console.warn('[generation]', { event: 'cancel_failed', attemptId, status: response.status });
      }).catch((error) => {
        console.warn('[generation]', { event: 'cancel_failed', attemptId, message: error?.message });
      });
    };
    signal?.addEventListener('abort', cancel, { once: true });
    let openedSession = null;
    try {
      let interruption;
      try {
        for await (const event of streamBridgeEvents({ url, token: this.token, body, signal })) {
          if (event.type === 'session') openedSession = event.conversation;
          yield event;
        }
        return;
      } catch (error) {
        if (!(error instanceof BridgeStreamInterrupted) || signal?.aborted) throw error;
        console.warn('[generation]', { event: 'stream_interrupted', attemptId, reason: error.reason, message: error.message });
        interruption = error;
      }
      for (const delay of RECOVERY_DELAYS_MS) {
        await waitToSynchronize(delay, signal);
        try {
          yield* streamBridgeEvents({ url: `${resultUrl}?reason=${interruption.reason}`,
            token: this.token, body, signal, synchronize: true, expectedSession: openedSession });
          return;
        } catch (error) {
          if (!(error instanceof BridgeStreamInterrupted) || signal?.aborted) throw error;
          console.warn('[generation]', { event: 'sync_interrupted', attemptId, reason: error.reason, message: error.message });
          interruption = error;
        }
      }
      throw interruption;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  }
  /** @param {{question?: string, nodeId?:string}} [context] @param {AbortSignal} [signal] */
  async *authorExplainer({ question, nodeId } = {}, signal) {
    yield* withNode(adaptTextGeneration(this.generate({ kind: 'explain', question }, signal)), nodeId);
  }
  async *answerBranch(context, signal) {
    const sourceSession = context.conversation;
    const block = context.anchor?.block?.block_id;
    const input = { kind: 'ask', question: context.question || '', selected_text: context.selected_text || '',
      ...(context.quick_ask ? { quick_ask: true } : {}),
      ...(context.lens ? { lens: context.lens } : {}), ...(context.instruction ? { instruction: context.instruction } : {}),
      ...(block ? { visual_source: selectedVisualSource(context.parent_markdown || '', block) } : {}),
      ...(!sourceSession ? { article: { title: context.parent_title, markdown: context.parent_markdown } } : {}),
      ...(context.attachments?.length ? { attachments: context.attachments } : {}) };
    yield* withNode(adaptTextGeneration(this.generate(input, signal, sourceSession)), context.node_id);
  }
  /** @param {{nodeId: string, session: import('../../core/conversation.js').BackendConversation}} context @param {AbortSignal} signal */
  async *continueAnswer({ nodeId, session }, signal) {
    yield* withNode(adaptTextGeneration(this.generate({ kind: 'continue' }, signal, undefined, session)), nodeId);
  }
}
async function* withNode(events, nodeId) {
  for await (const event of events) {
    if (event.type === 'conversation' || event.type === 'session') {
      if (nodeId) yield { ...event, nodeId };
    } else yield event;
  }
}

/** Native bridge protocol; a validated terminal event is required even for empty text. */
export async function* streamBridgeEvents({
  url, token = '', body, signal = undefined, synchronize = false, expectedSession = null,
}) {
  let response;
  try {
    response = await fetch(url, { method: synchronize ? 'GET' : 'POST',
      headers: { Accept: 'text/event-stream', Authorization: `Bearer ${token}`,
        ...(!synchronize ? { 'Content-Type': 'application/json' } : {}) },
      ...(!synchronize ? { body: JSON.stringify(body) } : {}), signal, ...addressSpaceHint(url) });
  } catch (error) { throw networkStreamError(error, signal); }
  if (!response.ok) {
    const detail = await response.json().catch(() => ({}));
    throw new ProviderError(detail.error?.message || `Bridge returned HTTP ${response.status}.`,
      { status: response.status, code: detail.error?.code || String(response.status) });
  }
  if (!response.body) throw new BridgeStreamInterrupted(new ProviderError('The bridge did not return a stream.', { code: 'no_stream' }), 'eof');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let openedSession = expectedSession;
  let completion = null;
  function parse(frame) {
    const data = frame.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trimStart()).join('\n');
    if (!data) return null;
    let event;
    try { event = JSON.parse(data); } catch { throw new ProviderError('Malformed bridge event.', { code: 'conversation_incomplete' }); }
    if (event.type === 'error') throw new ProviderError(event.message || 'Generation failed.', { code: event.code || 'turn_failed' });
    if (completion) throw new ProviderError('Events arrived after completion.', { code: 'conversation_invalid' });
    if (event.type === 'session' || event.type === (synchronize ? 'synchronized' : 'completed')) {
      const session = normalizeBackendConversation(event.session);
      if (!session || session.backend !== body.backend || (body.sourceSession &&
        (session.sessionId === body.sourceSession.sessionId || session.scopeId !== body.sourceSession.scopeId))
        || (body.resumeSession && !sameBackendConversation(session, body.resumeSession))
        || (openedSession && !sameBackendConversation(session, openedSession))) {
        throw new ProviderError('Invalid generation session.', { code: 'conversation_invalid' });
      }
      if (event.type === 'session') {
        openedSession = session;
        return { type: 'session', conversation: session };
      }
      if (synchronize && typeof event.markdown !== 'string') {
        throw new ProviderError('Invalid synchronized generation result.', { code: 'conversation_invalid' });
      }
      completion = { type: 'conversation', conversation: session, ...(synchronize ? { markdown: event.markdown } : {}) };
      return null;
    }
    if (!synchronize && event.type === 'text' && typeof event.delta === 'string') return event;
    if (!synchronize && event.type === 'search' && typeof event.id === 'string' && ['searching', 'completed'].includes(event.status)) return event;
    throw new ProviderError('Invalid bridge event.', { code: 'conversation_invalid' });
  }
  try {
    while (true) {
      const chunk = await reader.read().catch((error) => { throw networkStreamError(error, signal); });
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      const frames = buffer.split(/\r?\n\r?\n/); buffer = frames.pop() || '';
      for (const frame of frames) { const event = parse(frame); if (event) yield event; }
    }
    buffer += decoder.decode();
    if (buffer.trim()) {
      throw new BridgeStreamInterrupted(new ProviderError('Truncated bridge event.', { code: 'conversation_incomplete' }), 'truncated');
    }
    if (!completion) {
      throw new BridgeStreamInterrupted(new ProviderError('The bridge did not complete its session.', { code: 'conversation_incomplete' }), 'eof');
    }
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    yield completion;
  } catch (error) { throw normalizeProviderError(error); }
  finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}
