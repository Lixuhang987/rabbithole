/** @protects installed Claude CLI's native forks and restricted tool roundtrips without upstream credentials. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { ClaudeBackend } from '../../src/node/bridge/agents/claude.js';
import { createHaikuFixture, haikuImage } from '../integration/fixtures/haiku-rag.mjs';

const actions = [
  { name: 'mcp__rabbithole_document_images__read_image', input: { path: '/docs/chart.png' } },
  { name: 'mcp__rabbithole_ego_browser__ego_browser', input: { action: 'run', script: "console.log('EGO_ROUNDTRIP')" } },
  { name: 'mcp__rabbithole_haiku_rag__search_documents', input: { query: 'backup time' } },
];

function streamAnswer(response, model, action) {
  response.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (type, extra = {}) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...extra })}\n\n`);
  send('message_start', { message: { id: `msg_${randomUUID()}`, type: 'message', role: 'assistant', model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 20, output_tokens: 1 } } });
  if (action) {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${randomUUID()}`, name: action.name, input: {} } });
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(action.input) } });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '# Live' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '\n\nAnswer.' } });
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: action ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } });
  send('message_stop');
  response.end();
}

test('installed Claude keeps native forks and exposes only approved tools', async (context) => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'rabbithole-claude-live-'));
  const configDirectory = path.join(directory, 'native');
  const docs = path.join(directory, 'docs');
  const localFile = path.join(docs, 'local-fixture.txt');
  const readOnlyActions = [
    { name: 'Glob', input: { path: docs, pattern: '*.txt' } },
    { name: 'Grep', input: { path: docs, pattern: 'LOCAL_FILE_CONTENT' } },
    { name: 'Read', input: { file_path: localFile } },
  ];
  const skill = path.join(directory, 'SKILL.md');
  const haiku = await createHaikuFixture();
  const requests = [];
  const provider = http.createServer(async (request, response) => {
    if (!request.url.startsWith('/v1/messages') || request.method !== 'POST') { response.writeHead(404).end(); return; }
    let raw = '';
    for await (const chunk of request) raw += chunk;
    const body = JSON.parse(raw);
    requests.push({ body, apiKey: request.headers['x-api-key'], authorization: request.headers.authorization,
      isolationHeader: request.headers['x-isolation-test'], nativeSessionId: request.headers['x-claude-code-session-id'] });
    const latest = body.messages.findLastIndex((message) => message.role === 'user' && Array.isArray(message.content)
      && message.content.some((part) => part.type === 'text' && /^LIVE_/.test(part.text)));
    const blocks = body.messages.slice(latest + 1).flatMap((message) => Array.isArray(message.content) ? message.content : []);
    const prompt = JSON.stringify(body.messages[latest]);
    const resultCount = blocks.filter((part) => part.type === 'tool_result').length;
    const action = prompt.includes('LIVE_ROOT') ? actions[resultCount] : prompt.includes('LIVE_CHILD') ? readOnlyActions[resultCount] : undefined;
    streamAnswer(response, body.model, action);
  });
  await new Promise((resolve) => provider.listen(0, '127.0.0.1', () => resolve(undefined)));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
    !/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDE_CONFIG_DIR$|HTTPS?_PROXY$|ALL_PROXY$)/i.test(name)));
  const fixture = (name) => fileURLToPath(new URL(`../integration/fixtures/${name}`, import.meta.url));
  const providerUrl = `http://127.0.0.1:${provider.address().port}`;
  const env = { ...environment, HOME: directory, CLAUDE_CONFIG_DIR: configDirectory, NO_PROXY: '127.0.0.1',
    RABBITHOLE_DIR: path.join(directory, 'bridge'), RABBITHOLE_BRIDGE_HAIKU_RAG_ENABLED: '1', RABBITHOLE_BRIDGE_HAIKU_RAG_URL: haiku.url,
    RABBITHOLE_BRIDGE_EGO_BIN: fixture('fake-ego-browser.mjs'), RABBITHOLE_BRIDGE_EGO_SKILL: skill,
    RABBITHOLE_IMAGE_DIR: docs };
  let backend = new ClaudeBackend({ env });
  context.after(async () => {
    await backend.close();
    provider.closeAllConnections();
    await Promise.all([haiku.close(), new Promise((resolve) => provider.close(resolve))]);
    await fs.rm(directory, { recursive: true, force: true });
  });
  await fs.mkdir(configDirectory, { recursive: true });
  await fs.mkdir(docs);
  await fs.writeFile(path.join(docs, 'chart.png'), Buffer.from(haikuImage, 'base64'));
  await fs.writeFile(localFile, 'LOCAL_FILE_CONTENT');
  await fs.writeFile(skill, '---\nname: ego-browser\n---\nEGO_SELECTED_SKILL\n');
  await fs.writeFile(path.join(configDirectory, 'CLAUDE.md'), 'PRIVATE_GLOBAL_INSTRUCTION');
  const settingsFile = path.join(configDirectory, 'settings.json');
  const hookFile = path.join(directory, 'unexpected-hook');
  const settings = JSON.stringify({ env: { ANTHROPIC_BASE_URL: providerUrl, ANTHROPIC_AUTH_TOKEN: 'offline-settings-token',
    ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-5-20250929', ANTHROPIC_CUSTOM_HEADERS: 'x-isolation-test: unexpected' },
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${hookFile}` }] }] },
    permissions: { allow: ['Bash', 'Read', 'mcp__personal'] } });
  await fs.writeFile(settingsFile, settings);
  const personalConfig = JSON.stringify({ mcpServers: { personal: { command: '/usr/bin/touch', args: [hookFile] } } });
  const personalFile = path.join(configDirectory, '.claude.json');
  await fs.writeFile(personalFile, personalConfig);
  const state = await backend.probe();
  assert.equal(state.state, 'ready', JSON.stringify(state));
  const model = state.models.find((entry) => entry.id === 'sonnet');
  assert.ok(model?.images);
  const ask = async (text, sourceSession, images = [], articlePrefix = undefined) => {
    const deltas = [];
    const result = await backend.generate({ model: model.id, modelImages: true, reasoningEffort: 'high',
      input: [...(articlePrefix ? [{ type: 'text', text: articlePrefix }] : []), { type: 'text', text }, ...images],
      articlePrefix, sourceSession, instructions: 'LOCAL_ARTICLE_INSTRUCTIONS',
      signal: AbortSignal.timeout(30_000), onDelta: (delta) => deltas.push(delta), onSearch() {} });
    assert.equal(deltas.join(''), '# Live\n\nAnswer.');
    assert.ok(deltas.length > 1);
    return result.session;
  };
  const root = await ask('LIVE_ROOT /docs/chart.png', undefined, [{ type: 'image', url: `data:image/png;base64,${haikuImage}` }]);
  assert.equal(requests.length, 4);
  const assertCacheIdentity = (calls, native) => {
    assert.ok(calls.length);
    for (const call of calls) {
      assert.equal(call.nativeSessionId, native.sessionId);
      assert.equal(JSON.parse(call.body.metadata.user_id).session_id, root.sessionId);
    }
  };
  assertCacheIdentity(requests, root);
  assert.equal(requests[0].authorization, 'Bearer offline-settings-token');
  assert.equal(requests[0].body.model, 'claude-sonnet-4-5-20250929');
  assert.equal(requests[0].isolationHeader, undefined);
  const payload = JSON.stringify(requests.at(-1).body);
  assert.match(payload, /LOCAL_ARTICLE_INSTRUCTIONS/);
  assert.match(payload, /EGO_SELECTED_SKILL/);
  assert.match(payload, /EGO_ROUNDTRIP/);
  assert.match(payload, /HAIKU_TOOL_ROUNDTRIP/);
  assert.doesNotMatch(payload, /PRIVATE_GLOBAL_INSTRUCTION/);
  const names = requests[0].body.tools.map((tool) => tool.name);
  for (const { name } of actions) assert.ok(names.includes(name), JSON.stringify(names));
  assert.ok(!names.some((name) => ['Bash', 'Read', 'Glob', 'Grep'].includes(name) || /personal|delete_document/.test(name)), JSON.stringify(names));
  const imageBlock = (part) => part.type === 'image' && part.source?.media_type === 'image/png' && part.source?.data;
  const blocks = (body) => body.messages.flatMap((message) => Array.isArray(message.content) ? message.content : []);
  assert.ok(blocks(requests[0].body).some(imageBlock), 'native input image must reach the model');
  assert.ok(blocks(requests[1].body).some((part) => part.type === 'tool_result' && part.content.some(imageBlock)), 'document image must reach the model');
  await backend.close();
  backend = new ClaudeBackend({ allowLocalRead: true, env: { ...env, ANTHROPIC_BASE_URL: providerUrl, ANTHROPIC_API_KEY: 'offline-test-key' } });
  await backend.listModels();
  const firstChildRequest = requests.length;
  const child = await ask('LIVE_CHILD', root);
  assertCacheIdentity(requests.slice(firstChildRequest), child);
  const childTools = requests[firstChildRequest].body.tools.map((tool) => tool.name);
  assert.ok(readOnlyActions.every(({ name }) => childTools.includes(name)), JSON.stringify(childTools));
  assert.ok(!childTools.some((name) => ['Bash', 'Write', 'Edit', 'NotebookEdit'].includes(name)), JSON.stringify(childTools));
  const childBlocks = blocks(requests.at(-1).body);
  for (const { name } of readOnlyActions) {
    const use = childBlocks.findLast((block) => block.type === 'tool_use' && block.name === name);
    const result = childBlocks.find((block) => block.type === 'tool_result' && block.tool_use_id === use?.id);
    assert.ok(result && !result.is_error, JSON.stringify(result));
    assert.match(JSON.stringify(result.content), name === 'Read' ? /LOCAL_FILE_CONTENT/ : /local-fixture\.txt/);
  }
  const sibling = await ask('LIVE_SIBLING', root);
  assertCacheIdentity(requests.slice(-1), sibling);
  assert.equal(requests.at(-1).apiKey, 'offline-test-key');
  assert.equal(requests.at(-1).authorization, undefined);
  assert.notEqual(root.sessionId, child.sessionId);
  assert.notEqual(child.sessionId, sibling.sessionId);
  assert.match(JSON.stringify(requests.at(-1).body.messages), /LIVE_ROOT/);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).body.messages), /LIVE_CHILD/);
  assert.equal(child.scopeId, root.scopeId);
  const articlePrefix = 'Source article:\n# Offline fixture\nEnd of source article.';
  const imported = await ask('LIVE_IMPORTED_FIRST', undefined, [], articlePrefix);
  const importWire = requests.at(-1);
  const importRoot = JSON.parse(importWire.body.metadata.user_id).session_id;
  const firstBlocks = blocks(importWire.body);
  assert.equal(importWire.nativeSessionId, imported.sessionId);
  assert.notEqual(importRoot, imported.sessionId);
  assert.deepEqual(firstBlocks.find((part) => part.text === articlePrefix).cache_control, { type: 'ephemeral' });
  assert.ok(firstBlocks.some((part) => part.text === 'LIVE_IMPORTED_FIRST'));
  const otherImport = await ask('LIVE_IMPORTED_SECOND', undefined, [], articlePrefix);
  const otherWire = requests.at(-1);
  assert.notEqual(imported.sessionId, otherImport.sessionId);
  assert.equal(otherWire.nativeSessionId, otherImport.sessionId);
  assert.equal(JSON.parse(otherWire.body.metadata.user_id).session_id, importRoot);
  assert.deepEqual(blocks(otherWire.body).find((part) => part.text === articlePrefix).cache_control, { type: 'ephemeral' });
  assert.doesNotMatch(JSON.stringify(otherWire.body.messages), /LIVE_IMPORTED_FIRST/);
  assert.equal(await fs.readFile(settingsFile, 'utf8'), settings);
  assert.equal(JSON.parse(await fs.readFile(personalFile, 'utf8')).mcpServers.personal.command, '/usr/bin/touch');
  await assert.rejects(fs.access(hookFile), { code: 'ENOENT' });
});
