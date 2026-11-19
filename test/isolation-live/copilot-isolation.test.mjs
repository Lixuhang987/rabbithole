/** @protects installed Copilot streaming, persisted forks and bridge-owned native tool isolation against a loopback model. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CopilotBackend } from '../../src/node/bridge/agents/copilot.js';
import { createHaikuFixture, haikuImage } from '../integration/fixtures/haiku-rag.mjs';
import { receivedPng } from '../support/provider-images.mjs';
import { HAIKU_TOOLS } from '../../src/node/bridge/agents/haiku-rag.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rabbithole-copilot-live-'));
const home = path.join(tmp, 'home');
const configRoot = path.join(home, '.copilot');
const haiku = await createHaikuFixture();
const requests = [];
const provider = http.createServer(async (req, res) => {
  assert.equal(req.headers.authorization, 'Bearer offline-test-key', 'native provider credentials must be reused');
  assert.equal(req.headers['x-fixture'], 'native-overlay', 'provider headers must survive the headless overlay');
  let raw = ''; for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  assert.equal(body.model, 'wire-deployment', 'the native model selection and provider deployment may differ');
  requests.push(body);
  const latest = body.messages.findLastIndex((message) => message.role === 'user' && JSON.stringify(message.content).includes('LIVE-'));
  const toolCount = body.messages.slice(latest).filter((message) => message.role === 'tool').length;
  const marker = JSON.stringify(body.messages[latest]).match(/LIVE-IMAGE:(chart|detail|text)/)?.[1];
  const actions = marker ? (marker === 'text' ? [] : [
    { name: 'rabbithole_document_images-read_image', arguments: { path: `/docs/${marker}.png` } },
  ]) : [
    { name: 'rabbithole_ego_browser-ego_browser', arguments: { action: 'run', script: "console.log('EGO_TOOL_ROUNDTRIP')" } },
    { name: 'rabbithole_haiku_rag-search_documents', arguments: { query: '青鹭备份时间' } },
    { name: 'rabbithole_haiku_rag-get_document_asset', arguments: { document_id: 'manual', asset_id: 'img-timing', revision: 'parse-v1', source: 'notes' } },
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
const configPath = path.join(configRoot, 'settings.json');
const original = JSON.stringify({ model: 'private-model', skillDirectories: ['private-skills'],
  installedPlugins: ['private-plugin'], customInstructions: 'PRIVATE_CUSTOM_INSTRUCTION' });
await fs.writeFile(configPath, original);
const mcpConfig = path.join(configRoot, 'mcp-config.json');
const originalMcp = JSON.stringify({ mcpServers: { personal: { command: 'personal-mcp-must-not-start', args: [] } } });
await fs.writeFile(mcpConfig, originalMcp);
const egoSkill = path.join(home, '.agents/skills/ego-browser/SKILL.md');
await fs.mkdir(path.dirname(egoSkill), { recursive: true });
await fs.writeFile(egoSkill, '---\nname: ego-browser\n---\nEGO_SELECTED_SKILL_INSTRUCTION\n');
const unrelated = path.join(home, '.agents/skills/unrelated/SKILL.md');
await fs.mkdir(path.dirname(unrelated), { recursive: true });
await fs.writeFile(unrelated, '---\nname: unrelated\ndescription: PRIVATE_SKILL_DESCRIPTION\n---\nPRIVATE_SKILL_BODY');
await fs.writeFile(path.join(configRoot, 'AGENTS.md'), 'PRIVATE_GLOBAL_INSTRUCTION');
await fs.writeFile(path.join(configRoot, 'copilot-instructions.md'), 'PRIVATE_GLOBAL_INSTRUCTION');
await fs.writeFile(path.join(configRoot, 'private.md'), 'PRIVATE_CUSTOM_INSTRUCTION');
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('COPILOT_'))),
  HOME: home, COPILOT_HOME: configRoot, COPILOT_OFFLINE: 'true',
  RABBITHOLE_DIR: path.join(tmp, 'bridge'), RABBITHOLE_BRIDGE_COPILOT_BIN: undefined,
  COPILOT_PROVIDER_BASE_URL: `http://127.0.0.1:${address.port}/v1`, COPILOT_PROVIDER_TYPE: 'openai',
  COPILOT_PROVIDER_API_KEY: 'offline-test-key', COPILOT_PROVIDER_BEARER_TOKEN: undefined,
  COPILOT_PROVIDER_WIRE_API: 'completions', COPILOT_MODEL: 'native-model', COPILOT_PROVIDER_VISION: 'true',
  COPILOT_PROVIDER_WIRE_MODEL: 'wire-deployment', COPILOT_PROVIDER_MODEL_ID: 'gpt-4.1',
  COPILOT_PROVIDER_HEADERS: 'X-Fixture: native-overlay', COPILOT_PROVIDER_MAX_OUTPUT_TOKENS: '4096',
  COPILOT_GITHUB_TOKEN: undefined, GH_TOKEN: undefined, GITHUB_TOKEN: undefined, COPILOT_ALLOW_ALL: 'true',
  RABBITHOLE_BRIDGE_EGO_BIN: fileURLToPath(new URL('../integration/fixtures/fake-ego-browser.mjs', import.meta.url)),
  RABBITHOLE_BRIDGE_HAIKU_RAG_URL: haiku.url, RABBITHOLE_IMAGE_DIR: path.join(tmp, 'images') };
await fs.mkdir(env.RABBITHOLE_IMAGE_DIR);
for (const name of ['chart', 'detail']) await fs.writeFile(path.join(env.RABBITHOLE_IMAGE_DIR, `${name}.png`), Buffer.from(haikuImage, 'base64'));
let backend = new CopilotBackend({ env });
const generate = async (text, sourceSession = undefined, modelImages = true) => {
  const chunks = [];
  const result = await backend.generate({ model: 'gpt-4.1', modelImages, input: [{ type: 'text', text },
    ...(text.includes('LIVE-ROOT') ? [{ type: 'image', url: `data:image/png;base64,${haikuImage}` }] : [])],
    instructions: 'Answer the reader directly. Use the bridge tools when needed.', reasoningEffort: 'default',
    sourceSession, signal: AbortSignal.timeout(60000), onDelta: (delta) => chunks.push(delta) });
  assert.equal(result.text, 'Live answer.'); assert.equal(chunks.join(''), result.text);
  assert.ok(chunks.length >= 2, 'installed CLI must forward deltas before the completed text part');
  return result.session;
};
try {
  assert.ok(backend.executable, 'installed Copilot is required for this opt-in acceptance test');
  const models = await backend.listModels();
  assert.deepEqual(models.map((model) => model.id), ['gpt-4.1']);
  assert.equal(models[0].images, true);
  let imageSession;
  for (const name of ['chart', 'detail', 'text']) {
    const before = requests.length;
    imageSession = await generate(`LIVE-IMAGE:${name}`, imageSession, name !== 'text');
    const turn = requests.slice(before);
    if (name === 'text') assert.doesNotMatch(JSON.stringify(turn[0].tools), /read_image/);
    else {
      assert.match(JSON.stringify(turn.at(-1).messages), new RegExp(`Local image source: /docs/${name}\\.png`));
      assert.ok(receivedPng(turn.at(-1).messages, haikuImage), 'provider receives an input image rather than base64 text');
    }
  }
  const beforeRoot = requests.length;
  const root = await generate('LIVE-ROOT: use the browser and knowledge-base tools');
  const rootRequests = requests.slice(beforeRoot);
  assert.ok(rootRequests.length >= 4, 'the native MCP tools must complete their model/tool round trips');
  assert.ok(JSON.stringify(rootRequests[0].messages).includes(haikuImage), 'native prompt image bytes reach the provider');
  assert.match(JSON.stringify(rootRequests), /EGO_TOOL_ROUNDTRIP/);
  assert.match(JSON.stringify(rootRequests), /HAIKU_TOOL_ROUNDTRIP/);
  assert.ok(JSON.stringify(rootRequests).includes(haikuImage), 'native tool image bytes reach the provider');
  const tools = rootRequests[0].tools.map((tool) => tool.function.name);
  assert.deepEqual(tools.filter((name) => name.startsWith('rabbithole_haiku_rag-')).sort(),
    HAIKU_TOOLS.map((name) => `rabbithole_haiku_rag-${name}`).sort());
  assert.ok(tools.includes('rabbithole_ego_browser-ego_browser'));
  assert.equal(tools.some((name) => /bash|edit|skill|task|personal|delete_document/.test(name)), false);
  assert.match(JSON.stringify(rootRequests[0]), /EGO_SELECTED_SKILL_INSTRUCTION/);
  assert.doesNotMatch(JSON.stringify(rootRequests), /PRIVATE_(?:AGENT|SKILL|GLOBAL|CUSTOM)/);
  await backend.close(); backend = new CopilotBackend({ env });
  const beforeChild = requests.length;
  const child = await generate('LIVE-CHILD: independent follow-up', root);
  assert.notEqual(child.sessionId, root.sessionId); assert.equal(child.scopeId, root.scopeId);
  assert.match(JSON.stringify(requests[beforeChild].messages), /LIVE-ROOT/);
  const sibling = await generate('LIVE-SIBLING: another follow-up', root);
  assert.notEqual(sibling.sessionId, child.sessionId);
  assert.doesNotMatch(JSON.stringify(requests.at(-1).messages), /LIVE-CHILD/);
  const cancellation = new AbortController();
  const cancelTimeout = setTimeout(() => cancellation.abort(), 15000);
  try {
    await assert.rejects(backend.generate({ model: 'gpt-4.1', input: [{ type: 'text', text: 'LIVE-SLOW: cancel this answer' }],
      instructions: 'Answer directly.', reasoningEffort: 'default', sourceSession: root, signal: cancellation.signal,
      onDelta: () => cancellation.abort() }), { name: 'AbortError' });
  } finally { clearTimeout(cancelTimeout); }
  await generate('LIVE-AFTER-STOP: another independent follow-up', root);
  assert.equal(await fs.readFile(configPath, 'utf8'), original);
  assert.equal(await fs.readFile(mcpConfig, 'utf8'), originalMcp);
  console.log('ok installed Copilot: native deltas, independent forks after restart, isolated Ego/haiku tools and image round trips');
} finally {
  await backend.close(); provider.closeAllConnections(); await new Promise((resolve) => provider.close(resolve));
  await haiku.close(); await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5 });
}
