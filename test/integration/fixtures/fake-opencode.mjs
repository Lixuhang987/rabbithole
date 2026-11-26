#!/usr/bin/env node
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

if (process.argv.includes('--version')) { console.log('1.19.2'); process.exit(0); }
if (!process.argv.includes('serve')) process.exit(1);
const config = JSON.parse(await fs.readFile(path.join(process.env.OPENCODE_CONFIG_DIR, 'opencode.json'), 'utf8'));
if (config.model) config.model = config.model.replace(/\{env:([^}]+)\}/g, (_, name) => process.env[name] || '');
const historyFile = process.env.FAKE_OPENCODE_HISTORY;
const history = await fs.readFile(historyFile, 'utf8').then(JSON.parse, () => ({}));
const streams = new Set();
const pending = new Map();
const record = async (entry) => fs.appendFile(process.env.FAKE_OPENCODE_RECORD, JSON.stringify(entry) + '\n');
await record({ launch: process.argv.slice(2), config, configRoot: process.env.XDG_CONFIG_HOME,
  home: process.env.OPENCODE_TEST_HOME, projectDisabled: process.env.OPENCODE_DISABLE_PROJECT_CONFIG });
const save = () => fs.writeFile(historyFile, JSON.stringify(history));
const emit = (type, properties) => {
  for (const stream of streams) stream.write(`data: ${JSON.stringify({ type, properties })}\n\n`);
};
const server = http.createServer(async (req, res) => {
  const reply = (value, status = 200) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (req.headers.authorization !== 'Basic ' + Buffer.from(`opencode:${process.env.OPENCODE_SERVER_PASSWORD}`).toString('base64')) return reply({}, 401);
  const url = new URL(req.url, 'http://localhost');
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = raw ? JSON.parse(raw) : undefined;
  const parts = url.pathname.split('/').filter(Boolean);
  if (url.pathname === '/global/health') return reply({ healthy: true, version: '1.19.2' });
  if (url.pathname === '/config') return reply(config);
  if (url.pathname === '/agent') return reply([{ name: 'rabbithole', permission: [] }]);
  if (url.pathname === '/mcp') return reply(Object.fromEntries(Object.keys(config.mcp || {}).map((name) => [name, { status: 'connected' }])));
  if (url.pathname === '/provider') return reply({ connected: ['test'], default: { test: 'vision' }, all: [{ id: 'test', name: 'Test', models: {
    vision: { id: 'vision', name: 'OpenCode Vision', capabilities: { input: { image: true } }, variants: { high: {}, max: {} } },
    text: { id: 'text', name: 'OpenCode Text', capabilities: { input: { image: false } }, variants: {} },
  } }, { id: 'unconfigured', models: { hidden: { id: 'hidden' } } }] });
  if (url.pathname === '/event') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"server.connected","properties":{}}\n\n');
    streams.add(res); res.once('close', () => streams.delete(res)); return;
  }
  if (parts[0] !== 'session') return reply({}, 404);
  await record({ method: req.method, route: url.pathname, directory: url.searchParams.get('directory'), body });
  if (parts.length === 1 && req.method === 'POST') {
    const id = `ses_${randomUUID().replaceAll('-', '')}`;
    history[id] = { id, turns: [], permission: body.permission };
    await save(); return reply(history[id]);
  }
  const source = history[parts[1]];
  if (!source) return reply({ message: 'Missing session' }, 404);
  if (parts[2] === 'fork') {
    const id = `ses_${randomUUID().replaceAll('-', '')}`;
    history[id] = { ...structuredClone(source), id, parentID: source.id, permission: undefined };
    await save(); return reply(history[id]);
  }
  if (parts[2] === 'abort') {
    pending.get(source.id)?.(); pending.delete(source.id); return reply(true);
  }
  if (parts.length === 2) {
    if (req.method === 'PATCH') { Object.assign(source, body); await save(); }
    return reply(source);
  }
  if (parts[2] !== 'message') return reply({}, 404);
  const prompt = body.parts.filter((part) => part.type === 'text').map((part) => part.text).join('');
  const inherited = structuredClone(source.turns);
  source.turns.push(body); await save();
  await record({ prompt, sessionID: source.id, inherited });
  const messageID = `msg_${randomUUID()}`;
  const partID = `prt_${randomUUID()}`;
  const part = { type: 'text', id: partID, messageID, sessionID: source.id, text: '' };
  emit('message.updated', { info: { id: messageID, sessionID: source.id, role: 'assistant' } });
  emit('message.part.updated', { part: { ...part } });
  const reasoning = { ...part, id: 'reason_' + partID, type: 'reasoning', text: 'PRIVATE_THINKING' };
  emit('message.part.updated', { part: reasoning });
  emit('message.part.delta', { sessionID: source.id, messageID, partID: reasoning.id, field: 'text', delta: 'HIDDEN_REASONING' });
  emit('message.part.delta', { sessionID: 'unrelated', messageID, partID, field: 'text', delta: 'UNRELATED' });
  emit('message.part.delta', { sessionID: source.id, messageID, partID, field: 'text', delta: '# OpenCode\n\n' });
  const failure = prompt.includes('FAIL') && !history.failedOnce;
  if (failure) { history.failedOnce = true; await save(); }
  const slow = prompt.includes('SLOW') && !history.delayedOnce;
  if (slow) { history.delayedOnce = true; await save(); }
  const timer = setTimeout(async () => {
    pending.delete(source.id);
    const text = '# OpenCode\n\nAnswer: ' + prompt;
    emit('message.part.delta', { sessionID: source.id, messageID, partID, field: 'text', delta: 'Answer: ' + prompt });
    const info = { id: messageID, role: 'assistant', sessionID: source.id, finish: 'stop', time: { completed: Date.now() },
      tokens: { input: 10, output: 5, cache: { read: 3, write: 0 } }, ...(failure ? { error: { name: 'APIError', data: { message: 'Provider failed' } } } : {}) };
    source.answer = text; await save();
    emit('message.part.updated', { part: { ...part, text } });
    emit('message.updated', { info });
    emit('session.status', { sessionID: source.id, status: { type: 'idle' } });
    reply({ info, parts: [{ ...part, text }] });
  }, slow ? 10000 : 60);
  pending.set(source.id, () => {
    clearTimeout(timer); emit('session.error', { sessionID: source.id, error: { name: 'MessageAbortedError' } });
    reply({ info: { error: { name: 'MessageAbortedError' } }, parts: [] });
  });
});
server.listen(0, '127.0.0.1', () => console.log(`opencode server listening on http://127.0.0.1:${server.address().port}`));
process.on('SIGTERM', () => { for (const cancel of pending.values()) cancel(); server.closeAllConnections(); server.close(() => process.exit(0)); });
