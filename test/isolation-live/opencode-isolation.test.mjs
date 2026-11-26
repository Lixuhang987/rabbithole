/** @protects installed OpenCode streaming, persisted forks, local reads, knowledge-base document listing and native tool isolation against a loopback model. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OpenCodeBackend } from '../../src/node/bridge/agents/opencode.js';
import { GENERATION_SYSTEM_PROMPT_V1 } from '../../src/core/prompts/generation-v1.js';
import { createHaikuFixture, haikuImage } from '../integration/fixtures/haiku-rag.mjs';
import { receivedPng } from '../support/provider-images.mjs';
import { HAIKU_TOOLS } from '../../src/node/bridge/agents/haiku-rag.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rabbithole-opencode-live-'));
const home = path.join(tmp, 'home');
const configRoot = path.join(tmp, 'config/opencode');
const localDirectory = path.join(tmp, 'local-documents');
const localFile = path.join(localDirectory, 'reading-fixture.txt');
const localText = `local-reading-marker ${randomUUID()}`;
await fs.mkdir(localDirectory);
await fs.writeFile(localFile, localText);
const haiku = await createHaikuFixture();
const requests = [];
const listDocumentsTool = 'rabbithole_haiku_rag_list_documents';
const provider = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer offline-test-key', 'native provider credentials must be reused');
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  requests.push(body);
  const latest = body.messages.findLastIndex((message) => message.role === 'user' && JSON.stringify(message.content).includes('LIVE-'));
  const toolCount = body.messages.slice(latest).filter((message) => message.role === 'tool').length;
  const prompt = JSON.stringify(body.messages[latest]);
  const marker = prompt.match(/LIVE-IMAGE:(chart|detail|text)/)?.[1];
  const actions = marker ? (marker === 'text' ? [] : [
    { name: 'rabbithole_document_images_read_image', arguments: { path: `/docs/${marker}.png` } },
  ]) : [
    ...(/LIVE-(ROOT|CHILD):/.test(prompt) ? [
      { name: 'glob', arguments: { path: localDirectory, pattern: '*.txt' } },
      { name: 'grep', arguments: { path: localDirectory, pattern: 'local-reading-marker' } },
      { name: 'read', arguments: { filePath: localFile } },
      { name: listDocumentsTool, arguments: {} },
    ] : []),
    { name: 'rabbithole_ego_browser_ego_browser', arguments: { action: 'run', script: "console.log('EGO_TOOL_ROUNDTRIP')" } },
    { name: 'rabbithole_haiku_rag_search_documents', arguments: { query: '青鹭备份时间' } },
    { name: 'rabbithole_haiku_rag_get_document_asset', arguments: { document_id: 'manual', asset_id: 'img-timing', revision: 'parse-v1', source: 'notes' } },
  ];
  const action = actions[toolCount];
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  const send = (delta, finish_reason = null, usage = undefined) => res.write(`data: ${JSON.stringify({ id: 'chat-live', object: 'chat.completion.chunk',
    created: 1, model: 'native-model', choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}) })}\n\n`);
  send({ role: 'assistant' });
  if (action) {
    send({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.arguments) } }] });
    send({}, 'tool_calls'); res.end('data: [DONE]\n\n');
  } else {
    send({ content: 'Live ' });
    const timer = setTimeout(() => { send({ content: 'answer.' }); send({}, 'stop', { prompt_tokens: 20, completion_tokens: 4, total_tokens: 24 }); res.end('data: [DONE]\n\n'); },
      JSON.stringify(body.messages[latest]).includes('LIVE-SLOW') ? 10000 : 100);
    res.once('close', () => clearTimeout(timer));
  }
});
await new Promise((resolve) => provider.listen(0, '127.0.0.1', () => resolve(undefined)));
const address = provider.address();
assert.ok(address && typeof address !== 'string');
await fs.mkdir(configRoot, { recursive: true });
const configPath = path.join(configRoot, 'opencode.jsonc');
const original = '// User-owned config must remain byte-identical\n' + JSON.stringify({
  enabled_providers: ['fixture'], model: '{env:RABBITHOLE_OPENCODE_MODEL}',
  provider: { fixture: { npm: '@ai-sdk/openai-compatible', name: 'Offline fixture', options: { baseURL: `http://127.0.0.1:${address.port}/v1` },
    models: { 'alternate-model': { name: 'Alternate', limit: { context: 128000, output: 4096 } },
      'native-model': { name: 'Native test', limit: { context: 128000, output: 4096 }, modalities: { input: ['text', 'image'], output: ['text'] }, variants: { high: {} } } } } },
  plugin: ['unrelated-plugin-must-not-load'], instructions: ['private.md'],
  mcp: { personal: { type: 'local', command: ['personal-mcp-must-not-start'] } },
  agent: { personal: { prompt: 'PRIVATE_AGENT_INSTRUCTION', mode: 'primary' } },
}, null, 2);
await fs.writeFile(configPath, original);
await fs.mkdir(path.join(tmp, 'data/opencode'), { recursive: true });
const authPath = path.join(tmp, 'data/opencode/auth.json');
const originalAuth = JSON.stringify({ fixture: { type: 'api', key: 'offline-test-key' } });
await fs.writeFile(authPath, originalAuth, { mode: 0o600 });
const egoSkill = path.join(home, '.agents/skills/ego-browser/SKILL.md');
await fs.mkdir(path.dirname(egoSkill), { recursive: true });
await fs.writeFile(egoSkill, '---\nname: ego-browser\n---\nEGO_SELECTED_SKILL_INSTRUCTION\n');
const unrelated = path.join(home, '.agents/skills/unrelated/SKILL.md');
await fs.mkdir(path.dirname(unrelated), { recursive: true });
await fs.writeFile(unrelated, '---\nname: unrelated\ndescription: PRIVATE_SKILL_DESCRIPTION\n---\nPRIVATE_SKILL_BODY');
await fs.writeFile(path.join(configRoot, 'AGENTS.md'), 'PRIVATE_GLOBAL_INSTRUCTION');
await fs.writeFile(path.join(configRoot, 'private.md'), 'PRIVATE_CUSTOM_INSTRUCTION');
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.dirname(configRoot), XDG_DATA_HOME: path.join(tmp, 'data'),
  XDG_STATE_HOME: path.join(tmp, 'state'), XDG_CACHE_HOME: path.join(tmp, 'cache'), RABBITHOLE_DIR: path.join(tmp, 'bridge'),
  OPENCODE_CONFIG: undefined, OPENCODE_CONFIG_DIR: undefined, OPENCODE_CONFIG_CONTENT: undefined, OPENCODE_DB: undefined,
  RABBITHOLE_BRIDGE_OPENCODE_BIN: undefined,
  RABBITHOLE_BRIDGE_EGO_BIN: fileURLToPath(new URL('../integration/fixtures/fake-ego-browser.mjs', import.meta.url)),
  RABBITHOLE_BRIDGE_HAIKU_RAG_URL: haiku.url, RABBITHOLE_OPENCODE_MODEL: 'fixture/native-model', RABBITHOLE_IMAGE_DIR: path.join(tmp, 'images') };
await fs.mkdir(env.RABBITHOLE_IMAGE_DIR);
for (const name of ['chart', 'detail']) await fs.writeFile(path.join(env.RABBITHOLE_IMAGE_DIR, `${name}.png`), Buffer.from(haikuImage, 'base64'));
let backend = new OpenCodeBackend({ env });
function assertLocalReads(turn) {
  const final = turn.at(-1).messages;
  const latest = final.findLastIndex((message) => message.role === 'user' && /LIVE-(ROOT|CHILD):/.test(JSON.stringify(message.content)));
  const outputs = final.slice(latest).filter((message) => message.role === 'tool');
  assert.ok(turn[0].tools.some((tool) => tool.function.name === 'read'), 'the model can call OpenCode’s native read tool');
  assert.ok(JSON.stringify(outputs[0]).includes(localFile), 'glob finds files outside the bridge workspace');
  assert.ok(JSON.stringify(outputs[1]).includes(localText), 'grep searches files outside the bridge workspace');
  assert.ok(JSON.stringify(outputs[2]).includes(localText), 'read returns contents from outside the bridge workspace');
}
function assertDocumentListing(turn) {
  const system = turn[0].messages.filter((message) => message.role === 'system').map((message) => message.content).join('\n');
  assert.ok(system.includes(listDocumentsTool), 'the prompt uses the registered document list tool name');
  assert.doesNotMatch(system, /\blist_documents\b/);
  const final = turn.at(-1).messages;
  const latest = final.findLastIndex((message) => message.role === 'user' && /LIVE-(ROOT|CHILD):/.test(JSON.stringify(message.content)));
  const call = final.slice(latest + 1).flatMap((message) => message.tool_calls || []).find((entry) => entry.function.name === listDocumentsTool);
  assert.ok(call, 'OpenCode sends the document list call in the model history');
  const result = final.find((message) => message.role === 'tool' && message.tool_call_id === call.id);
  assert.match(JSON.stringify(result?.content ?? ''), /Manual/, 'OpenCode returns the haiku.rag document list to the model');
}
const generate = async (text, sourceSession = undefined, model = 'fixture/native-model') => {
  const chunks = [];
  const result = await backend.generate({ model, modelImages: model === 'fixture/native-model', input: [{ type: 'text', text }],
    instructions: GENERATION_SYSTEM_PROMPT_V1, reasoningEffort: model === 'fixture/native-model' ? 'high' : 'default',
    sourceSession, signal: AbortSignal.timeout(60000), onDelta: (delta) => chunks.push(delta) });
  assert.equal(result.text, 'Live answer.'); assert.equal(chunks.join(''), result.text);
  assert.ok(chunks.length >= 2, 'installed CLI must forward deltas before the completed text part');
  return result.session;
};
try {
  assert.ok(backend.executable, 'installed OpenCode is required for this opt-in acceptance test');
  const models = await backend.listModels();
  assert.deepEqual(models.map((model) => model.id), ['fixture/native-model', 'fixture/alternate-model']);
  assert.equal(models[0].images, true);
  let imageSession;
  for (const name of ['chart', 'detail', 'text']) {
    const before = requests.length;
    imageSession = await generate(`LIVE-IMAGE:${name}`, imageSession, name === 'text' ? 'fixture/alternate-model' : undefined);
    const turn = requests.slice(before);
    if (name === 'text') assert.doesNotMatch(JSON.stringify(turn[0].tools), /read_image/);
    else {
      assert.match(JSON.stringify(turn.at(-1).messages), new RegExp(`Local image source: /docs/${name}\\.png`));
      assert.ok(receivedPng(turn.at(-1).messages, haikuImage), 'provider receives an input image rather than base64 text');
    }
  }
  const beforeRoot = requests.length;
  const root = await generate('LIVE-ROOT: use the browser and knowledge-base tools');
  assert.equal((await backend.request(`/session/${root.sessionId}/message`)).at(-1).info.variant, 'high');
  const rootRequests = requests.slice(beforeRoot);
  assertLocalReads(rootRequests);
  assertDocumentListing(rootRequests);
  assert.ok(rootRequests.length >= 4, 'the native MCP tools must complete their model/tool round trips');
  assert.match(JSON.stringify(rootRequests), /EGO_TOOL_ROUNDTRIP/);
  assert.match(JSON.stringify(rootRequests), /HAIKU_TOOL_ROUNDTRIP/);
  assert.ok(JSON.stringify(rootRequests).includes(haikuImage), 'native tool image bytes reach the provider');
  const tools = rootRequests[0].tools.map((tool) => tool.function.name);
  assert.deepEqual(tools.filter((name) => name.startsWith('rabbithole_haiku_rag_')).sort(),
    HAIKU_TOOLS.map((name) => `rabbithole_haiku_rag_${name}`).sort());
  assert.ok(tools.includes('rabbithole_ego_browser_ego_browser'));
  assert.equal(tools.some((name) => /bash|shell|edit|write|patch|skill|task|personal|delete_document/.test(name)), false);
  assert.match(JSON.stringify(rootRequests[0]), /EGO_SELECTED_SKILL_INSTRUCTION/);
  assert.doesNotMatch(JSON.stringify(rootRequests), /PRIVATE_(?:AGENT|SKILL|GLOBAL|CUSTOM)/);
  await backend.close(); backend = new OpenCodeBackend({ env });
  const beforeChild = requests.length;
  const child = await generate('LIVE-CHILD: independent follow-up', root);
  const childRequests = requests.slice(beforeChild);
  assertLocalReads(childRequests);
  assertDocumentListing(childRequests);
  assert.notEqual(child.sessionId, root.sessionId); assert.equal(child.scopeId, root.scopeId);
  assert.match(JSON.stringify(requests[beforeChild].messages), /LIVE-ROOT/);
  const sibling = await generate('LIVE-SIBLING: another follow-up', root);
  assert.notEqual(sibling.sessionId, child.sessionId);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /LIVE-CHILD/);
  const cancellation = new AbortController();
  const cancelTimeout = setTimeout(() => cancellation.abort(), 15000);
  try {
    await assert.rejects(backend.generate({ model: 'fixture/native-model', input: [{ type: 'text', text: 'LIVE-SLOW: cancel this answer' }],
      instructions: 'Answer directly.', reasoningEffort: 'high', sourceSession: root, signal: cancellation.signal,
      onDelta: () => cancellation.abort() }), { name: 'AbortError' });
  } finally { clearTimeout(cancelTimeout); }
  await generate('LIVE-AFTER-STOP: another independent follow-up', root);
  assert.equal(await fs.readFile(configPath, 'utf8'), original);
  assert.equal(await fs.readFile(authPath, 'utf8'), originalAuth);
  console.log('ok installed OpenCode: native deltas, local reads, independent forks after restart, isolated Ego/haiku tools and image round trips');
} finally {
  await backend.close(); provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve));
  await haiku.close(); await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
}
