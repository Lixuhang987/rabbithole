/** @protects Claude Code catalog, streamed generation, native forks and isolated tools through the HTTP bridge. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createBridge } from '../../src/node/bridge/server.js';
import { HttpStore } from '../../src/web/store/http-store.js';
import { createHoleFromMarkdown } from '../../src/web/transport/direct-host.js';

test('Claude streams independent, tool-enabled native answers without binding cancelled or truncated turns', async (testContext) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rabbithole-claude-'));
  const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
  const configDirectory = path.join(directory, 'native');
  const skill = path.join(directory, 'SKILL.md');
  const record = path.join(directory, 'wire.jsonl');
  await fs.mkdir(configDirectory);
  await fs.writeFile(skill, '---\nname: ego-browser\n---\nEGO_SKILL_BODY\n');
  const missing = path.join(directory, 'missing');
  const wire = new Map();
  const upstream = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    wire.set(request.headers['x-claude-code-session-id'], {
      body: JSON.parse(Buffer.concat(chunks).toString()), url: request.url, apiKey: request.headers['x-api-key'],
      size: Buffer.concat(chunks).length, length: Number(request.headers['content-length']),
    });
    response.end('{}');
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', () => resolve(undefined)));
  testContext.after(() => {
    upstream.closeAllConnections();
    return new Promise(resolve => upstream.close(resolve));
  });
  const env = { ...process.env, CLAUDE_CONFIG_DIR: configDirectory, FAKE_CLAUDE_RECORD: record,
    FAKE_CLAUDE_PROVIDER_REQUESTS: '1', ANTHROPIC_BASE_URL: `http://127.0.0.1:${upstream.address().port}/custom`,
    ANTHROPIC_API_KEY: 'offline-wire-key',
    RABBITHOLE_DIR: path.join(directory, 'store'), RABBITHOLE_BRIDGE_CLAUDE_BIN: fixture('fake-claude.mjs'),
    RABBITHOLE_BRIDGE_CODEX_BIN: missing, RABBITHOLE_BRIDGE_COPILOT_BIN: missing, RABBITHOLE_BRIDGE_OPENCODE_BIN: missing,
    RABBITHOLE_BRIDGE_EGO_BIN: fixture('fake-ego-browser.mjs'), RABBITHOLE_BRIDGE_EGO_SKILL: skill,
    RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: '1', RABBITHOLE_BRIDGE_HAIKU_RAG_URL: 'http://127.0.0.1:8766/mcp' };
  let bridge = await createBridge({ port: 0, env });
  testContext.after(async () => { await bridge.close(); await fs.rm(directory, { recursive: true, force: true }); });
  const start = async () => { await bridge.start(); return bridge.refreshState(); };
  let holeId;
  const request = (input, sourceSession, signal, resumeSession = undefined, attemptId = undefined) => fetch(`${bridge.url}/bridge/generate`, {
    method: 'POST', signal, headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ attemptId, backend: 'claude', model: 'sonnet', reasoning: 'high', input, sourceSession, resumeSession, holeId }),
  });
  const events = async (input, sourceSession, resumeSession = undefined) => {
    const response = await request(input, sourceSession, undefined, resumeSession);
    assert.equal(response.status, 200, await (response.ok ? '' : response.text()));
    return (await response.text()).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
  };
  const records = async () => (await fs.readFile(record, 'utf8')).trim().split('\n').map((line) => JSON.parse(line));
  const state = await start();
  const agent = state.agents.find((entry) => entry.id === 'claude');
  assert.equal(agent?.state, 'ready');
  assert.deepEqual(agent.models.map((model) => model.id), ['sonnet', 'haiku']);
  assert.ok(agent.models[0].reasoning.options.includes('high'));
  const canvasStore = new HttpStore({ base_url: bridge.url, token: bridge.token });
  const folder = await canvasStore.createFolder({ name: 'Research', instructions: 'Use examples.\n' });
  const canvas = createHoleFromMarkdown({ markdown: '# Research', folderId: folder.folderId });
  await canvasStore.saveHole(canvas);
  holeId = canvas.hole_id;
  const root = await events({ kind: 'explain', question: 'ROOT_CONTEXT' });
  assert.equal(root.filter(({ type }) => type === 'text').map(({ delta }) => delta).join(''), '# Claude\n\nAnswer.');
  assert.deepEqual(root.filter(({ type }) => type === 'search').map(({ status }) => status), ['searching', 'completed']);
  assert.equal(root.at(-1).type, 'completed');
  const source = root.at(-1).session;
  assert.equal(source.backend, 'claude');
  await fs.writeFile(path.join(env.RABBITHOLE_DIR, 'bridge-config.json'), JSON.stringify({ claude: { allow_local_read: true } }));
  await bridge.close();
  bridge = await createBridge({ port: 0, env });
  await start();
  const image = { kind: 'image', data_url: 'data:image/png;base64,AQID' };
  const [child, sibling] = await Promise.all([
    events({ kind: 'ask', question: 'CHILD_CONTEXT', attachments: [image] }, source),
    events({ kind: 'ask', question: 'SIBLING_CONTEXT' }, source),
  ]);
  assert.notEqual(child.at(-1).session.sessionId, source.sessionId);
  assert.notEqual(child.at(-1).session.sessionId, sibling.at(-1).session.sessionId);
  const assertCacheRoot = (session, rootSession) => {
    const request = wire.get(session.sessionId);
    assert.ok(request, 'the native session header reaches upstream unchanged');
    assert.deepEqual(JSON.parse(request.body.metadata.user_id), { device_id: 'fixture-device', session_id: rootSession.sessionId });
    assert.equal(request.apiKey, 'offline-wire-key');
    assert.equal(request.url, '/custom/v1/messages?beta=true');
    assert.equal(request.size, request.length);
    assert.deepEqual(request.body.system, wire.get(source.sessionId).body.system);
    return request.body.messages;
  };
  assertCacheRoot(source, source);
  assert.match(JSON.stringify(assertCacheRoot(child.at(-1).session, source)), /CHILD_CONTEXT/);
  assertCacheRoot(sibling.at(-1).session, source);
  const [rootCall, ...branches] = await records();
  assert.ok([rootCall, ...branches].every((call) => call.cwd === folder.directory));
  const tools = (call, flag) => call.args[call.args.indexOf(flag) + 1].split(',');
  const localTools = ['Read', 'Glob', 'Grep'];
  assert.ok(!tools(rootCall, '--tools').some((name) => localTools.includes(name)));
  const imageCall = branches.find((call) => call.parts.some((part) => part.type === 'image'));
  assert.deepEqual(imageCall.parts.at(-1).source, { type: 'base64', media_type: 'image/png', data: 'AQID' });
  for (const call of branches) {
    assert.equal(call.parentId, source.sessionId);
    assert.equal(call.instructions, rootCall.instructions);
    assert.match(call.inherited.join(''), /ROOT_CONTEXT/);
    assert.doesNotMatch(call.inherited.join(''), /CHILD_CONTEXT/);
    assert.ok(call.args.includes('--fork-session'));
    assert.ok(localTools.every((name) => tools(call, '--tools').includes(name) && tools(call, '--allowedTools').includes(name)));
    assert.ok(!tools(call, '--tools').some((name) => ['Bash', 'Write', 'Edit', 'NotebookEdit'].includes(name)));
  }
  assert.ok(rootCall.args.includes('--safe-mode'));
  assert.ok(rootCall.args.includes('high'));
  assert.match(rootCall.instructions, /EGO_SKILL_BODY/);
  assert.match(rootCall.instructions, /read_image.*exact path/);
  const retiredTask = await request({ kind: 'author', source: { markdown: 'Faithful source material.' } });
  assert.equal(retiredTask.status, 400);
  assert.equal((await retiredTask.json()).error.code, 'input_invalid');
  assert.equal((await records()).length, 1 + branches.length);
  await events({ kind: 'explain', question: 'Explain ![A figure](/docs/figure.png).' });
  assert.equal((await records()).at(-1).instructions, rootCall.instructions);
  assert.deepEqual(Object.keys(rootCall.servers).sort(), ['rabbithole_document_images', 'rabbithole_ego_browser', 'rabbithole_haiku_rag']);
  const allow = rootCall.args[rootCall.args.indexOf('--allowedTools') + 1].split(',');
  assert.ok(allow.includes('mcp__rabbithole_haiku_rag__search_documents'));
  assert.ok(allow.includes('mcp__rabbithole_document_images__read_image'));
  assert.ok(!allow.some((name) => name === 'Bash' || name === 'Read' || name.includes('*')));
  for (const invalid of [{ ...source, scopeId: randomUUID() }, { ...source, sessionId: randomUUID() }]) {
    const response = await request({ kind: 'ask', question: 'wrong history' }, invalid);
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'conversation_unavailable');
  }
  const eof = await events({ kind: 'ask', question: 'EOF_TEST' }, source);
  assert.equal(eof.at(-1).code, 'conversation_incomplete');
  assert.ok(!eof.some(({ type }) => type === 'completed'));
  const unauthorized = await request({ kind: 'explain', question: 'AUTH_TEST' });
  assert.equal(unauthorized.status, 503);
  const { error } = await unauthorized.json();
  assert.equal(error.code, 'agent_signed_out');
  assert.match(error.message, /check your provider credentials/i);
  assert.doesNotMatch(error.message, /PRIVATE_GATEWAY_ERROR/);
  const controller = new AbortController();
  const stoppedAttempt = randomUUID().replaceAll('-', '');
  const stopped = await request({ kind: 'ask', question: 'STOP_TEST' }, source, controller.signal, undefined, stoppedAttempt);
  const reader = stopped.body.getReader();
  let started = '';
  while (!started.includes('# Claude')) {
    const { value, done } = await reader.read();
    assert.equal(done, false);
    started += new TextDecoder().decode(value);
  }
  const stoppedSession = started.split('\n').filter((line) => line.startsWith('data: '))
    .map((line) => JSON.parse(line.slice(6))).find(({ type }) => type === 'session').session;
  controller.abort();
  await assert.rejects(reader.read(), { name: 'AbortError' });
  const cancel = await fetch(`${bridge.url}/bridge/generate/${stoppedAttempt}/cancel`, {
    method: 'POST', headers: { Authorization: `Bearer ${bridge.token}` },
  });
  assert.equal(cancel.status, 204);
  const deadline = Date.now() + 5000;
  while (!(await records()).some(({ cancelled }) => cancelled) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const cancelled = (await records()).find((call) => call.cancelled);
  assert.ok(cancelled);
  assert.equal(stoppedSession.sessionId, cancelled.cancelled);
  const retry = await events({ kind: 'continue' }, undefined, stoppedSession);
  assert.deepEqual(retry.at(-1).session, stoppedSession);
  const continuation = (await records()).at(-1);
  assert.equal(continuation.cwd, folder.directory);
  assert.match(continuation.inherited.join(''), /STOP_TEST/);
  assert.deepEqual(continuation.parts, [{ type: 'text', text: '继续' }]);
  assert.equal(continuation.args.includes('--fork-session'), false);
  const article = { title: 'Imported', markdown: '# Imported\nSOURCE_BODY' };
  const firstImport = (await events({ kind: 'ask', article, question: 'FIRST_IMPORTED_ASK' })).at(-1).session;
  const importKey = (session) => JSON.parse(wire.get(session.sessionId).body.metadata.user_id).session_id;
  const cacheRoot = importKey(firstImport);
  assert.notEqual(cacheRoot, firstImport.sessionId);
  const articleBlock = { type: 'text', text: 'Source article:\n# Imported\nSOURCE_BODY\nEnd of source article.', cache_control: { type: 'ephemeral' } };
  const firstBlocks = wire.get(firstImport.sessionId).body.messages[0].content;
  assert.deepEqual(firstBlocks[0], articleBlock);
  assert.match(firstBlocks[1].text, /FIRST_IMPORTED_ASK/);
  await bridge.close();
  bridge = await createBridge({ port: 0, env });
  await start();
  const nested = await events({ kind: 'ask', question: 'NESTED_CONTEXT' }, child.at(-1).session);
  assertCacheRoot(nested.at(-1).session, source);
  const nestedCall = (await records()).at(-1);
  assert.equal(nestedCall.parentId, child.at(-1).session.sessionId);
  assert.match(nestedCall.inherited.join(''), /CHILD_CONTEXT/);
  assert.doesNotMatch(nestedCall.inherited.join(''), /SIBLING_CONTEXT/);
  const secondImport = (await events({ kind: 'ask', article, question: 'SECOND_IMPORTED_ASK', attachments: [image] })).at(-1).session;
  assert.notEqual(firstImport.sessionId, secondImport.sessionId);
  assert.equal(importKey(secondImport), cacheRoot);
  const secondBlocks = wire.get(secondImport.sessionId).body.messages[0].content;
  assert.deepEqual(secondBlocks[0], articleBlock);
  assert.match(secondBlocks[1].text, /SECOND_IMPORTED_ASK/);
  assert.doesNotMatch(secondBlocks[1].text, /FIRST_IMPORTED_ASK/);
  assert.equal(secondBlocks[2].type, 'image');
  const importFork = (await events({ kind: 'ask', question: 'FORK_IMPORTED_ANSWER' }, firstImport)).at(-1).session;
  assert.equal(importKey(importFork), cacheRoot);
  const edited = (await events({ kind: 'ask', article: { ...article, markdown: `${article.markdown}\nREVISED` }, question: 'EDITED_IMPORTED_ASK' })).at(-1).session;
  assert.notEqual(importKey(edited), cacheRoot);
});
