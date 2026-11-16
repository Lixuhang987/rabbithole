#!/usr/bin/env node
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';

const record = (value) => fs.appendFileSync(process.env.FAKE_COPILOT_RECORD, JSON.stringify(value) + '\n');
record({ launch: process.argv.slice(2), allowAll: process.env.COPILOT_ALLOW_ALL });
let history = fs.existsSync(process.env.FAKE_COPILOT_HISTORY) ? JSON.parse(fs.readFileSync(process.env.FAKE_COPILOT_HISTORY, 'utf8')) : {};
const save = () => fs.writeFileSync(process.env.FAKE_COPILOT_HISTORY, JSON.stringify(history));
const configs = new Map();
const timers = new Map();
function send(message) {
  const body = JSON.stringify({ jsonrpc: '2.0', ...message });
  const frame = Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
  // Deliberately fragment both UTF-8 content and headers.
  process.stdout.write(frame.subarray(0, 19)); process.stdout.write(frame.subarray(19));
}
const event = (sessionId, type, data, extra = {}) => send({ method: 'session.event', params: { sessionId,
  event: { id: randomUUID(), type, data, ...extra } } });
/** @param {{id?: number, method?: string, params?: any}} message */
function handle({ id, method, params: body = {} }) {
  if (id === undefined) return;
  const sessionID = body.sessionId;
  record({ method, body, sessionID, ...(method === 'session.send' ? { prompt: body.prompt, inherited: [...history[sessionID]] } : {}) });
  let result = {};
  if (method === 'connect') result = { ok: true, protocolVersion: 3, version: '1.0.112' };
  if (method === 'auth.getStatus') result = { isAuthenticated: true };
  if (method === 'models.list') result = { models: process.env.FAKE_COPILOT_AUTO_ONLY === 'true' ? [] : [{ id: 'vision', name: 'Copilot Vision', capabilities: { supports: { vision: true, reasoningEffort: true } },
    supportedReasoningEfforts: ['low', 'max'], defaultReasoningEffort: 'max' }],
    auto: { defaultTier: 'balance', tiers: [{ id: 'balance', displayName: 'Auto', type: 'auto', status: { enabled: true } },
      { id: 'fusion', displayName: 'Fusion', type: 'fusion', status: { enabled: true } },
      { id: 'hidden', displayName: 'Hidden', type: 'auto', status: { enabled: true, pickerVisible: false } }] } };
  if (method === 'session.create' || method === 'sessions.fork') {
    if (method === 'sessions.fork' && !history[sessionID]) {
      send({ id, error: { code: -32603, message: 'Cannot fork session: no persisted or in-memory events found' } }); return;
    }
    const newId = randomUUID();
    history[newId] = method === 'sessions.fork' ? [...history[sessionID]] : [];
    configs.set(newId, body); save(); result = { sessionId: newId };
  }
  if (method === 'session.resume') { configs.set(sessionID, body); result = { sessionId: sessionID }; }
  if (method === 'session.tools.getCurrentMetadata') {
    const config = configs.get(sessionID);
    result = { tools: ['web_search', 'web_fetch'].map((name) => ({ name })) };
    for (const [mcpServerName, server] of Object.entries(config.mcpServers)) {
      for (const mcpToolName of server.tools) result.tools.push({ name: `${mcpServerName}-${mcpToolName}`, mcpServerName, mcpToolName });
    }
  }
  if (method === 'session.mcp.list') result = { servers: Object.keys(configs.get(sessionID).mcpServers).map((name) => ({ name, status: 'connected' })) };
  if (method === 'session.send') {
    const messageId = randomUUID(); result = { messageId };
    const prior = Object.values(history).flat().filter((text) => text === body.prompt).length;
    history[sessionID].push(body.prompt); save();
    const assistantId = randomUUID();
    event(sessionID, 'assistant.reasoning_delta', { deltaContent: 'PRIVATE_THINKING' });
    event(sessionID, 'assistant.message_start', { messageId: 'thinking', phase: 'thinking' });
    event(sessionID, 'assistant.message_delta', { messageId: 'thinking', deltaContent: 'PRIVATE_THINKING' });
    event(sessionID, 'assistant.message', { messageId: 'thinking', phase: 'thinking', content: 'PRIVATE_THINKING' });
    event(sessionID, 'assistant.message', { messageId: 'analysis-snapshot', phase: 'analysis', content: 'HIDDEN_REASONING' });
    event(sessionID, 'assistant.message_delta', { messageId: 'subagent', deltaContent: 'UNRELATED' }, { agentId: 'child' });
    event(sessionID, 'assistant.message_start', { messageId: assistantId, phase: 'response' });
    event(sessionID, 'assistant.message_delta', { messageId: assistantId, deltaContent: '# Copilot 中文\n\n' });
    if (body.prompt.includes('FAIL provider') && !prior) {
      event(sessionID, 'session.error', { message: 'provider failed' });
    } else {
      const timer = setTimeout(() => {
        event(sessionID, 'assistant.message_delta', { messageId: assistantId, deltaContent: 'Native answer.' });
        event(sessionID, 'assistant.message', { messageId: assistantId, content: '# Copilot 中文\n\nNative answer.' });
        event(sessionID, 'assistant.usage', { inputTokens: 20, outputTokens: 4,
          finishReason: body.prompt.includes('INCOMPLETE length') ? 'length' : 'stop' });
        event(sessionID, 'assistant.turn_end', {}); event(sessionID, 'session.idle', {});
      }, body.prompt.includes('SLOW cancelled') && !prior ? 10000 : 80);
      timers.set(sessionID, timer);
    }
  }
  if (method === 'session.abort') { clearTimeout(timers.get(sessionID)); event(sessionID, 'abort', {}); }
  send({ id, result });
}
let buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
  while (true) {
    const end = buffer.indexOf('\r\n\r\n'); if (end < 0) return;
    const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, end).toString())[1]);
    if (buffer.length < end + 4 + length) return;
    const message = JSON.parse(buffer.subarray(end + 4, end + 4 + length).toString());
    buffer = buffer.subarray(end + 4 + length); handle(message);
  }
});
process.stdin.on('end', () => { for (const timer of timers.values()) clearTimeout(timer); });
