/** @protects Copilot article generation, streaming, independent native forks and lifecycle through the real bridge. */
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

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rabbithole-copilot-'));
const fixture = (name) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));
const home = path.join(tmp, 'home');
const configDir = path.join(home, '.copilot');
await fs.mkdir(configDir, { recursive: true });
const userConfig = JSON.stringify({ model: 'private', skillDirectories: ['private-skills'] });
await fs.writeFile(path.join(configDir, 'settings.json'), userConfig);
const skill = path.join(home, '.agents/skills/ego-browser/SKILL.md');
await fs.mkdir(path.dirname(skill), { recursive: true });
await fs.writeFile(skill, '---\nname: ego-browser\n---\nEGO_SKILL_BODY\n');
const record = path.join(tmp, 'calls.jsonl');
const env = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('COPILOT_'))),
  HOME: home, COPILOT_HOME: configDir, XDG_CONFIG_HOME: path.join(home, '.config'), XDG_DATA_HOME: path.join(tmp, 'native'),
  RABBITHOLE_DIR: path.join(tmp, 'bridge'), RABBITHOLE_BRIDGE_CODEX_BIN: path.join(tmp, 'missing-codex'),
  RABBITHOLE_BRIDGE_COPILOT_BIN: fixture('fake-copilot.mjs'), RABBITHOLE_BRIDGE_EGO_BIN: fixture('fake-ego-browser.mjs'),
  RABBITHOLE_BRIDGE_HAIKU_RAG_URL: 'http://127.0.0.1:8766/mcp', FAKE_COPILOT_RECORD: record,
  FAKE_COPILOT_HISTORY: path.join(tmp, 'history.json'), FAKE_COPILOT_AUTO_ONLY: 'false', COPILOT_ALLOW_ALL: 'true' };
/** @type {Awaited<ReturnType<typeof createBridge>>} */
let bridge;
const hosts = [];
const settings = () => ({ backend: 'copilot', model: 'vision', reasoning: 'max', base_url: bridge.url, token: bridge.token });
const calls = async () => fs.readFile(record, 'utf8').then((value) => value.trim().split('\n').map((line) => JSON.parse(line)));
async function waitFor(read) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) { const result = await read(); if (result) return result; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error('Copilot did not reach the expected state');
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
  const open = state.agents.find((agent) => agent.id === 'copilot');
  assert.equal(open?.state, 'ready');
  assert.deepEqual(open.models.map((model) => model.id), ['auto', 'auto:fusion', 'vision']);
  assert.equal(open.models.find((model) => model.id === 'vision').images, true);
  assert.ok(open.models.find((model) => model.id === 'vision').reasoning.options.includes('max'));
  assert.deepEqual(open.models.find((model) => model.id === 'auto').reasoning.options, ['default']);
  const canvasStore = new HttpStore(settings());
  const folder = await canvasStore.createFolder({ name: 'Research', instructions: 'Use examples.\n' });
  const hole = createPendingHoleFromQuestion('root context', { folderId: folder.folderId });
  await canvasStore.saveHole(hole);
  const host = hostFor(hole);
  host.startRootAnswer();
  await waitFor(() => host.state.nodes.get(hole.root_id)?.markdown?.includes('# Copilot'));
  assert.equal(host.state.nodes.get(hole.root_id).extensions?.backend_conversation, undefined, 'streamed text must precede session binding');
  const root = await waitFor(() => host.state.nodes.get(hole.root_id)?.status === 'answered' && host.state.nodes.get(hole.root_id));
  assert.doesNotMatch(root.markdown, /PRIVATE_THINKING|HIDDEN_REASONING|UNRELATED/);
  assert.equal(root.markdown.match(/# Copilot/g).length, 1, 'part snapshots must not duplicate deltas');
  const source = root.extensions.backend_conversation;
  assert.equal(source.backend, 'copilot');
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
    if (event.type === 'conversation') assert.equal(event.conversation.backend, 'copilot');
  }
  const messages = (await calls()).filter((call) => call.method === 'session.send');
  assert.ok(messages.some((call) => call.body.attachments?.some((part) => part.type === 'blob' && part.data === 'AQID')));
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
  const interrupted = stopCalls.findIndex((call) => call.method === 'session.abort' && call.sessionID === stoppedSession);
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
  const sessions = (await calls()).filter((call) => ['session.create', 'session.resume'].includes(call.method));
  assert.equal(sessions.find((call) => call.method === 'session.create').body.workingDirectory, folder.directory);
  assert.equal(sessions.find((call) => call.method === 'session.resume' && call.sessionID === stoppedSession).body.workingDirectory, folder.directory);
  for (const { body } of sessions) {
    assert.equal(body.model, 'vision'); assert.equal(body.reasoningEffort, 'max');
    assert.equal(body.enableConfigDiscovery, false); assert.equal(body.enableSkills, false); assert.equal(body.enableFileHooks, false);
    assert.match(body.systemMessage.content, /EGO_SKILL_BODY/);
    assert.deepEqual(Object.keys(body.mcpServers).sort(), ['rabbithole_document_images', 'rabbithole_ego_browser', 'rabbithole_haiku_rag']);
    assert.deepEqual(body.mcpServers.rabbithole_document_images.tools, ['read_image']);
    assert.ok(body.mcpServers.rabbithole_haiku_rag.tools.includes('get_document_section'));
    assert.equal(body.mcpServers.rabbithole_haiku_rag.tools.includes('delete_document'), false);
  }
  const launch = (await calls()).find((call) => call.launch);
  assert.ok(launch.launch.includes('--headless')); assert.equal(launch.allowAll, 'false');
  assert.equal(await fs.readFile(path.join(configDir, 'settings.json'), 'utf8'), userConfig);
  await assert.rejects(async () => {
    for await (const _event of createProvider(settings()).generate({ kind: 'explain', question: 'INCOMPLETE length' })) { /* drain */ }
  }, { code: 'conversation_incomplete' });
  await bridge.close(); env.FAKE_COPILOT_AUTO_ONLY = 'true';
  const autoState = await start();
  assert.equal(autoState.agents.find((agent) => agent.id === 'copilot').state, 'ready');
  assert.deepEqual(autoState.agents.find((agent) => agent.id === 'copilot').models.map((model) => model.id), ['auto', 'auto:fusion']);
  let autoCompletion;
  for await (const event of createProvider({ ...settings(), model: 'auto', reasoning: 'default' }).generate({ kind: 'explain', question: 'Auto-only account' })) {
    if (event.type === 'conversation') autoCompletion = event.conversation;
  }
  assert.equal(autoCompletion.backend, 'copilot');
  for await (const _event of createProvider({ ...settings(), model: 'auto:fusion', reasoning: 'default' }).generate({ kind: 'explain', question: 'Fusion routing' })) { /* drain */ }
  assert.ok((await calls()).some((call) => call.method === 'session.model.switchAutoTier' && call.body.autoTier === 'fusion'));
  console.log('ok Copilot bridge: catalog, streaming, create/fork, imports, images, failure/abort and restart persistence');
} finally {
  await Promise.allSettled(hosts.map((host) => host.dispose())); await bridge?.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
