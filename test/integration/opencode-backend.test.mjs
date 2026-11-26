/** @protects OpenCode article generation, streaming, independent native forks and lifecycle through the real bridge. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBridge } from '../../src/node/bridge/server.js';
import { createProvider } from '../../src/web/provider/bridge-provider.js';
import { DirectRabbitholeHost, createPendingHoleFromQuestion, createHoleFromMarkdown } from '../../src/web/transport/direct-host.js';
import { HttpStore } from '../../src/web/store/http-store.js';
import { createPortableProjection } from '../../src/core/portable-projection.js';

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rabbithole-opencode-'));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const home = path.join(tmp, 'home');
const configDir = path.join(home, '.config/opencode');
await fs.mkdir(configDir, { recursive: true });
const userConfig = '{ // personal settings\n "model":"{env:RABBITHOLE_OPENCODE_MODEL}", "provider": {"test":{"options":{"baseURL":"http://provider.invalid"}}}, "plugin":["unrelated-plugin"], "instructions":["private.md"], "mcp":{"personal":{"type":"local","command":["never-start"]}}\n}';
await fs.writeFile(path.join(configDir, 'opencode.jsonc'), userConfig);
const skill = path.join(home, '.agents/skills/ego-browser/SKILL.md');
await fs.mkdir(path.dirname(skill), { recursive: true });
await fs.writeFile(skill, '---\nname: ego-browser\n---\nEGO_SKILL_BODY\n');
const record = path.join(tmp, 'calls.jsonl');
const env = { ...process.env, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(tmp, 'native'),
  RABBITHOLE_DIR: path.join(tmp, 'bridge'), RABBITHOLE_BRIDGE_CODEX_BIN: path.join(tmp, 'missing-codex'),
  RABBITHOLE_BRIDGE_OPENCODE_BIN: fixture('fake-opencode.mjs'), RABBITHOLE_BRIDGE_EGO_BIN: fixture('fake-ego-browser.mjs'),
  RABBITHOLE_BRIDGE_HAIKU_RAG_URL: 'http://127.0.0.1:8766/mcp', FAKE_OPENCODE_RECORD: record,
  FAKE_OPENCODE_HISTORY: path.join(tmp, 'history.json'), RABBITHOLE_OPENCODE_MODEL: 'test/text' };
/** @type {Awaited<ReturnType<typeof createBridge>>} */
let bridge;
const hosts = [];
const settings = () => ({ backend: 'opencode', model: 'test/vision', reasoning: 'max', base_url: bridge.url, token: bridge.token });
const calls = async () => fs.readFile(record, 'utf8').then((value) => value.trim().split('\n').map((line) => JSON.parse(line)));
async function waitFor(read) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { const result = await read(); if (result) return result; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error('OpenCode did not reach the expected state');
}
async function start() { bridge = await createBridge({ port: 0, env }); await bridge.start(); return bridge.refreshState(); }
function hostFor(hole) {
  const host = new DirectRabbitholeHost({ hole, provider: createProvider(settings(), { holeId: hole.folderId ? hole.hole_id : undefined }), store: new HttpStore(settings()) });
  hosts.push(host); return host;
}
async function ask(host, id, parent, question, attachments) {
  const result = await host.handleBrowserEvent({ type: 'branch_request', node_id: id, parent_id: parent, question,
    position: { x: 0, y: 0 }, ...(attachments ? { attachments } : {}) });
  assert.equal(result.ok, true);
  return waitFor(() => host.state.nodes.get(id)?.status === 'answered' && host.state.nodes.get(id));
}
try {
  const state = await start();
  const open = state.agents.find((agent) => agent.id === 'opencode');
  assert.equal(open?.state, 'ready');
  assert.deepEqual(open.models.map((model) => model.id), ['test/text', 'test/vision']);
  assert.equal(open.models.find((model) => model.id === 'test/vision').images, true);
  assert.ok(open.models.find((model) => model.id === 'test/vision').reasoning.options.includes('max'));
  assert.deepEqual(open.models.find((model) => model.id === 'test/text').reasoning.options, ['default']);
  const canvasStore = new HttpStore(settings());
  const folder = await canvasStore.createFolder({ name: 'Research', instructions: 'Use examples.\n' });
  const hole = createPendingHoleFromQuestion('root context', { folderId: folder.folderId });
  await canvasStore.saveHole(hole);
  const host = hostFor(hole);
  host.startRootAnswer();
  await waitFor(() => host.state.nodes.get(hole.root_id)?.markdown?.includes('# OpenCode'));
  assert.equal(host.state.nodes.get(hole.root_id).extensions?.backend_conversation, undefined, 'streamed text must precede session binding');
  const root = await waitFor(() => host.state.nodes.get(hole.root_id)?.status === 'answered' && host.state.nodes.get(hole.root_id));
  assert.doesNotMatch(root.markdown, /PRIVATE_THINKING|HIDDEN_REASONING|UNRELATED/);
  assert.equal(root.markdown.match(/# OpenCode/g).length, 1, 'part snapshots must not duplicate deltas');
  const source = root.extensions.backend_conversation;
  assert.equal(source.backend, 'opencode');
  const [child, sibling] = await Promise.all([ask(host, 'child', root.id, 'first child'), ask(host, 'sibling', root.id, 'sibling')]);
  assert.notEqual(child.extensions.backend_conversation.sessionId, sibling.extensions.backend_conversation.sessionId);
  const childCall = (await calls()).find((call) => call.prompt?.includes('first child'));
  const siblingCall = (await calls()).find((call) => call.prompt?.includes('sibling'));
  assert.match(JSON.stringify(childCall.inherited), /root context/);
  assert.doesNotMatch(JSON.stringify(siblingCall.inherited), /first child/);
  await ask(host, 'descendant', child.id, 'descendant');
  assert.match(JSON.stringify((await calls()).find((call) => call.prompt?.includes('descendant')).inherited), /first child/);
  const imported = createHoleFromMarkdown({ markdown: '# Imported\nFull imported body' });
  const importedHost = hostFor(imported);
  await ask(importedHost, 'import', imported.root_id, 'import question');
  const importedCall = (await calls()).find((call) => call.prompt?.includes('import question'));
  assert.match(importedCall.prompt, /Full imported body/); assert.deepEqual(importedCall.inherited, []);
  const image = 'data:image/png;base64,AQID';
  for await (const event of createProvider(settings()).generate({ kind: 'ask', question: 'image question',
    attachments: [{ kind: 'image', data_url: image }] }, undefined, source)) {
    if (event.type === 'completed') assert.equal(event.session.backend, 'opencode');
  }
  const messages = (await calls()).filter((call) => call.route?.endsWith('/message'));
  assert.ok(messages.some((call) => call.body.parts.some((part) => part.type === 'file' && part.url === image)));
  for (const { body } of messages) {
    assert.deepEqual(body.model, { providerID: 'test', modelID: 'vision' }); assert.equal(body.variant, 'max');
    assert.match(body.system, /列目录用 `read`；递归找文件时，绝对目录放 `glob\.path`，相对模式放 `glob\.pattern`/);
    assert.match(body.system, /搜文件内容用 `grep`，搜索词或正则表达式传给 `pattern`，不要用 `query`/);
    assert.match(body.system, /`rabbithole_haiku_rag_list_documents`/);
    assert.doesNotMatch(body.system, /\blist_documents\b/);
    assert.match(body.system, /EGO_SKILL_BODY/); assert.equal(body.agent, 'rabbithole');
  }
  const errors = []; host.onEvent = (event) => { if (event.type === 'node_error') errors.push(event); };
  await host.handleBrowserEvent({ type: 'branch_request', node_id: 'failure', parent_id: root.id, question: 'FAIL provider', position: { x: 0, y: 0 } });
  await waitFor(() => errors.length);
  assert.equal(host.state.nodes.get('failure').extensions?.backend_conversation, undefined);
  const failedSession = (await calls()).find((call) => call.prompt?.includes('FAIL provider')).sessionID;
  host.handleRetry({ node_id: 'failure' });
  const retried = await waitFor(() => host.state.nodes.get('failure')?.status === 'answered' && host.state.nodes.get('failure'));
  assert.equal(retried.extensions.backend_conversation.sessionId, failedSession);
  const continuedFailure = (await calls()).find((call) => call.sessionID === failedSession && call.prompt === '继续');
  assert.ok(continuedFailure);
  assert.match(JSON.stringify(continuedFailure.inherited), /FAIL provider/);
  await host.handleBrowserEvent({ type: 'branch_request', node_id: 'slow', parent_id: root.id, question: 'SLOW cancelled', position: { x: 0, y: 0 } });
  await waitFor(async () => (await calls()).some((call) => call.prompt?.includes('SLOW cancelled')));
  await waitFor(() => host.state.nodes.get('slow').extensions.generation.session);
  await host.handleBrowserEvent({ type: 'stop_generation', node_id: 'slow' });
  assert.equal(host.state.nodes.get('slow').extensions?.backend_conversation, undefined);
  const stoppedSession = (await calls()).find((call) => call.prompt?.includes('SLOW cancelled')).sessionID;
  host.handleRetry({ node_id: 'slow' });
  const restartedAttempt = await waitFor(() => host.state.nodes.get('slow')?.status === 'answered' && host.state.nodes.get('slow'));
  assert.equal(restartedAttempt.extensions.backend_conversation.sessionId, stoppedSession);
  const stopCalls = await calls();
  const sentContinuation = stopCalls.findIndex((call) => call.sessionID === stoppedSession && call.prompt === '继续');
  const interrupted = stopCalls.findIndex((call) => call.route?.endsWith(`/${stoppedSession}/abort`));
  const directory = (route) => stopCalls.find((call) => call.route === route)?.directory;
  assert.equal(directory('/session'), folder.directory);
  assert.equal(directory(`/session/${source.sessionId}/fork`), folder.directory);
  assert.equal(stopCalls[interrupted]?.directory, folder.directory);
  assert.equal(directory(`/session/${stoppedSession}/message`), folder.directory);
  assert.ok(interrupted >= 0 && sentContinuation > interrupted);
  await ask(host, 'after-stop', root.id, 'after cancellation');
  await host.flushSave();
  const stored = await new HttpStore(settings()).loadHole(hole.hole_id);
  assert.deepEqual(stored.nodes.find((node) => node.id === root.id).extensions.backend_conversation, source);
  assert.equal((await createPortableProjection(stored, {})).hole.nodes.find((node) => node.id === root.id).extensions.backend_conversation, undefined);
  await bridge.close(); await start();
  const reopened = hostFor(await new HttpStore(settings()).loadHole(hole.hole_id));
  const restarted = await ask(reopened, 'restart', child.id, 'after restart');
  assert.equal(restarted.extensions.backend_conversation.scopeId, source.scopeId);
  assert.match(JSON.stringify((await calls()).find((call) => call.prompt?.includes('after restart')).inherited), /first child/);
  const launch = (await calls()).find((call) => call.launch);
  assert.ok(launch.launch.includes('--pure')); assert.equal(launch.projectDisabled, 'true');
  assert.equal(launch.config.provider.test.options.baseURL, 'http://provider.invalid');
  assert.deepEqual(Object.keys(launch.config.mcp).sort(), ['rabbithole_document_images', 'rabbithole_ego_browser', 'rabbithole_haiku_rag']);
  assert.equal(launch.config.permission['*'], 'deny');
  assert.equal(launch.config.permission.rabbithole_haiku_rag_get_document_section, 'allow');
  assert.equal(launch.config.permission.rabbithole_haiku_rag_delete_document, undefined);
  assert.equal(await fs.readFile(path.join(configDir, 'opencode.jsonc'), 'utf8'), userConfig);
  console.log('ok OpenCode bridge: catalog, streaming, create/fork, imports, images, failure/abort and restart persistence');
} finally {
  await Promise.allSettled(hosts.map((host) => host.dispose())); await bridge?.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
