/** @protects native bridge requests, interrupted stream recovery, independent article sessions, Quick Ask retry routing, persistence and isolation. */
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createProvider } from '../../src/web/provider/bridge-provider.js';
import { DirectRabbitholeHost, createPendingHoleFromQuestion, createHoleFromMarkdown } from '../../src/web/transport/direct-host.js';
import { createPortableProjection } from '../../src/core/portable-projection.js';
import { createSnapshotProjection } from '../../src/core/snapshot-projection.js';
import { createBridge } from '../../src/node/bridge/server.js';
import { HttpStore } from '../../src/web/store/http-store.js';
import { createHaikuFixture, haikuImage } from './fixtures/haiku-rag.mjs';

const root = path.resolve(new URL('../..', import.meta.url).pathname);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'rabbithole-native-'));
const home = path.join(tmp, 'home');
const record = path.join(tmp, 'turns.ndjson');
const protocol = path.join(tmp, 'protocol.ndjson');
const launches = path.join(tmp, 'launches.ndjson');
const history = path.join(tmp, 'history.json');
const imageRoot = path.join(tmp, 'images');
const haiku = await createHaikuFixture();
await fs.mkdir(path.join(home, '.codex'), { recursive: true });
await fs.writeFile(path.join(home, '.codex/auth.json'), '{}');
const originalConfig = 'web_search = "cached"\n';
await fs.writeFile(path.join(home, '.codex/config.toml'), originalConfig);
const skill = path.join(home, '.agents/skills/ego-browser/SKILL.md');
await fs.mkdir(path.dirname(skill), { recursive: true });
await fs.writeFile(skill, '---\nname: ego-browser\ndescription: Browse with Ego.\n---\n\nEGO_BROWSER_SKILL_BODY\n');
const env = { ...process.env, HOME: home, CODEX_HOME: undefined, RABBITHOLE_DIR: path.join(tmp, 'data'),
  RABBITHOLE_IMAGE_DIR: imageRoot,
  RABBITHOLE_BRIDGE_CODEX_BIN: path.join(root, 'test/integration/fixtures/fake-codex.mjs'),
  RABBITHOLE_BRIDGE_EGO_BIN: path.join(root, 'test/integration/fixtures/fake-ego-browser.mjs'),
  RABBITHOLE_BRIDGE_HAIKU_RAG_URL: haiku.url,
  FAKE_CODEX_RECORD: record, FAKE_CODEX_HISTORY: history, FAKE_CODEX_PROTOCOL_RECORD: protocol,
  FAKE_CODEX_APP_SERVER_ARGS: launches };
const lines = async (file) => (await fs.readFile(file, 'utf8')).trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
const turns = () => lines(record);
const calls = () => lines(protocol);
/** @type {any} */
let bridge;
const hosts = [];
const generationLogs = [];
async function startBridge() {
  bridge = await createBridge({ port: 0, env, version: 'test', stateRefreshMs: 60000,
    logger: { log: (...args) => generationLogs.push(args) } });
  await bridge?.start(); await bridge.refreshState();
}
function settings(model = 'gpt-fake') { return { backend: 'codex', model, reasoning: 'medium', base_url: bridge.url, token: bridge.token }; }
/** @param {string} route @param {any} [options] */
async function request(route, { method = 'GET', body, headers = {}, authenticated = true } = {}) {
  return fetch(bridge.url + route, { method, headers: { ...(authenticated ? { Authorization: `Bearer ${bridge.token}` } : {}),
    ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
async function generate(input, options = {}) {
  const response = await request('/bridge/generate', { method: 'POST', body: { backend: 'codex', model: 'gpt-fake', reasoning: 'medium', input, ...options } });
  const wire = await response.text();
  if (!response.ok) return { status: response.status, error: JSON.parse(wire).error };
  return { status: response.status, events: wire.split(/\r?\n\r?\n/).filter(Boolean).map((frame) => JSON.parse(frame.slice(6))) };
}
async function waitFor(predicate) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { const result = await predicate(); if (result) return result; await new Promise((resolve) => setTimeout(resolve, 10)); }
  throw new Error('Timed out waiting for native generation');
}
function hostFor(hole, provider = createProvider(settings(), { holeId: hole.folderId ? hole.hole_id : undefined })) {
  const host = new DirectRabbitholeHost({ hole, provider, store: new HttpStore(settings()) });
  hosts.push(host); return host;
}
async function ask(host, id, parent, question, extra = {}) {
  const result = await host.handleBrowserEvent({ type: 'branch_request', node_id: id, parent_id: parent, question, position: { x: 0, y: 0 }, ...extra });
  assert.equal(result.ok, true);
  return waitFor(() => host.state.nodes.get(id)?.status === 'answered' && host.state.nodes.get(id));
}
try {
  await startBridge();
  assert.equal((await request('/bridge/ping', { authenticated: false })).status, 200);
  assert.equal((await request('/bridge/models', { authenticated: false })).status, 401);
  assert.equal((await request('/bridge/models', { headers: { Origin: 'https://attacker.example' } })).status, 403);
  const models = (await (await request('/bridge/models')).json()).models;
  assert.deepEqual(models.map((model) => model.id), ['gpt-fake', 'gpt-second']);
  const stateResponse = await request('/bridge/events');
  const stateReader = stateResponse.body.getReader();
  const stateText = new TextDecoder().decode((await stateReader.read()).value);
  assert.deepEqual(JSON.parse(stateText.split('data: ')[1].split('\n')[0]).agents.map((agent) => agent.id), ['codex', 'opencode', 'copilot', 'claude', 'antigravity']);
  await stateReader.cancel();

  const imports = path.join(imageRoot, 'imports');
  const outside = path.join(tmp, 'outside');
  const png = { extension: 'png', data: haikuImage };
  const importId = randomUUID();
  const postImages = (body, options = {}) => request('/bridge/document-images', { method: 'POST', body, ...options });
  assert.equal((await postImages({ importId, images: [png] }, { authenticated: false })).status, 401);
  assert.equal((await postImages({ importId, images: [png] }, { headers: { Origin: 'https://attacker.example' } })).status, 403);
  assert.equal((await postImages({ importId: '../outside', images: [png] })).status, 400);
  assert.equal((await postImages({ importId, images: Array(101).fill(png) })).status, 413);
  assert.equal((await postImages({ importId, images: [png, { ...png, extension: 'jpeg' }] })).status, 400);
  await assert.rejects(fs.stat(imageRoot), { code: 'ENOENT' });
  await fs.mkdir(imageRoot);
  await fs.mkdir(outside);
  await fs.symlink(outside, imports, 'dir');
  assert.equal((await postImages({ importId, images: [png] })).status, 500);
  assert.deepEqual(await fs.readdir(outside), []);
  await fs.unlink(imports);
  assert.deepEqual(await (await postImages({ importId, images: [png] })).json(), { saved: 1 });
  assert.equal((await postImages({ importId, images: [png] })).status, 409);
  assert.deepEqual(await fs.readFile(path.join(imports, importId, 'figure-1.png')), Buffer.from(haikuImage, 'base64'));

  const recoveryHole = createPendingHoleFromQuestion('LONG_RESPONSE disconnect recovery');
  const recoveryHost = hostFor(recoveryHole);
  const realFetch = globalThis.fetch;
  const requests = [];
  const drafts = [];
  recoveryHost.onEvent = (event) => { if (event.type === 'node_progress') drafts.push(event.markdown); };
  let dropped = false;
  let synchronizedWire = Promise.resolve('');
  try {
    globalThis.fetch = async (input, options) => {
      const url = new URL(String(input));
      if (!url.pathname.startsWith('/bridge/generate')) return realFetch(input, options);
      requests.push({ url, method: options?.method });
      const response = await realFetch(input, options);
      if (url.pathname !== '/bridge/generate') {
        synchronizedWire = response.clone().text();
        return response;
      }
      const reader = response.body.getReader();
      return new Response(new ReadableStream({
        async pull(controller) {
          if (dropped) {
            await reader.cancel();
            controller.error(new TypeError('Error in input stream'));
            return;
          }
          const decoder = new TextDecoder();
          let wire = '';
          while (!wire.includes('\n\n')) {
            const { value, done } = await reader.read();
            assert.equal(done, false);
            wire += decoder.decode(value, { stream: true });
          }
          assert.match(wire, /"type":"session"/);
          const draft = JSON.stringify({ type: 'text', delta: 'Stale streamed draft' });
          controller.enqueue(new TextEncoder().encode(wire + 'data: ' + draft + '\n\n'));
          dropped = true;
        },
      }, { highWaterMark: 0 }), { headers: response.headers });
    };
    recoveryHost.startRootAnswer();
    const recovered = await waitFor(() => recoveryHost.state.nodes.get(recoveryHole.root_id)?.status === 'answered'
      && recoveryHost.state.nodes.get(recoveryHole.root_id));
    assert.ok(drafts.some((markdown) => markdown.includes('Stale streamed draft')));
    assert.doesNotMatch(recovered.markdown, /Stale streamed draft/);
    assert.ok(recovered.markdown.endsWith('\n\nOK'));
    const events = (await synchronizedWire).split('\n').filter((line) => line.startsWith('data: ')).map((line) => JSON.parse(line.slice(6)));
    assert.deepEqual(events.map(({ type }) => type), ['synchronized']);
    assert.equal(events[0].markdown, 'OK');
    assert.deepEqual(events[0].session, recovered.extensions.backend_conversation);
    assert.equal((await turns()).length, 1);
    assert.deepEqual(requests.map(({ method }) => method), ['POST', 'GET']);
    assert.equal(requests[1].url.searchParams.get('reason'), 'network');
    const log = JSON.stringify(generationLogs);
    assert.match(log, /stream_disconnected/);
    assert.match(log, /sync_waiting/);
    assert.match(log, /sync_sent/);
    assert.doesNotMatch(log, /LONG_RESPONSE disconnect recovery/);
  } finally { globalThis.fetch = realFetch; }

  const large = 'ECHO_LARGE ' + '文'.repeat(6 * 1024 * 1024) + ' ARTICLE_TAIL';
  const echoed = await generate({ kind: 'explain', question: large });
  assert.equal(echoed.status, 200, JSON.stringify(echoed.error));
  assert.ok(echoed.events.filter((event) => event.type === 'text').map((event) => event.delta).join('').includes(large));
  assert.equal(echoed.events.at(-1).type, 'completed');
  assert.equal(echoed.events.at(-1).usage.cachedInputTokens, 5);
  const image = 'data:image/png;base64,AQID';
  const noImages = await generate({ kind: 'ask', question: 'Read this', attachments: [{ kind: 'image', data_url: image }] }, { model: 'gpt-second' });
  assert.equal(noImages.error.code, 'model_no_images');

  const canvasStore = new HttpStore(settings());
  const folder = await canvasStore.createFolder({ name: 'Research / Questions', instructions: 'Always give examples.\n' });
  assert.equal(await fs.realpath(folder.directory), folder.directory);
  assert.equal(await fs.readFile(path.join(folder.directory, 'AGENTS.md'), 'utf8'), 'Always give examples.\n');
  assert.equal(await fs.readFile(path.join(folder.directory, 'CLAUDE.md'), 'utf8'), 'Always give examples.\n');
  const renamed = await canvasStore.saveFolder(folder.folderId, { name: 'Research', instructions: 'Use diagrams.\n' });
  assert.equal(renamed.directory, folder.directory);
  assert.equal(await fs.readFile(path.join(folder.directory, 'CLAUDE.md'), 'utf8'), 'Use diagrams.\n');
  const agentsFile = path.join(folder.directory, 'AGENTS.md');
  const claudeFile = path.join(folder.directory, 'CLAUDE.md');
  await fs.writeFile(agentsFile, 'An external edit made before renaming.\n');
  const unrelatedFile = path.join(tmp, 'unrelated-instructions.md');
  await fs.writeFile(unrelatedFile, 'Leave this file alone.');
  await fs.unlink(claudeFile);
  await fs.symlink(unrelatedFile, claudeFile);
  const nameOnly = await canvasStore.saveFolder(folder.folderId, { name: 'Research notes' });
  assert.equal(nameOnly.instructions, 'An external edit made before renaming.\n');
  assert.equal(await fs.readFile(agentsFile, 'utf8'), nameOnly.instructions);
  assert.equal(await fs.readFile(claudeFile, 'utf8'), nameOnly.instructions);
  assert.equal(await fs.readFile(unrelatedFile, 'utf8'), 'Leave this file alone.');
  await fs.writeFile(agentsFile, 'Edited outside the browser.\n');
  const hole = createPendingHoleFromQuestion('SEARCH root context', { folderId: folder.folderId });
  await canvasStore.saveHole(hole);
  const host = hostFor(hole);
  const progress = []; host.onEvent = (event) => progress.push(event);
  host.startRootAnswer();
  const article = await waitFor(() => host.state.nodes.get(hole.root_id)?.status === 'answered' && host.state.nodes.get(hole.root_id));
  const source = article.extensions.backend_conversation;
  assert.equal(await fs.readFile(claudeFile, 'utf8'), 'Edited outside the browser.\n');
  assert.equal((await calls()).filter((call) => call.method === 'thread/start').at(-1).params.cwd, folder.directory);
  assert.equal((await turns()).at(-1).cwd, folder.directory);
  assert.equal(source.backend, 'codex');
  assert.ok(source.sessionId && source.scopeId);
  assert.match(article.markdown, /https:\/\/example.com\/search-result/);
  assert.doesNotMatch(article.markdown, /|I will search now/);
  assert.ok(progress.some((event) => event.type === 'node_search_status' && event.status === 'searching'));
  await host.flushSave();
  const persisted = await new HttpStore(settings()).loadHole(hole.hole_id);
  assert.deepEqual(persisted.nodes[0].extensions.backend_conversation, source);
  const store = { getAsset: async () => null };
  assert.equal((await createPortableProjection(persisted, {})).hole.nodes[0].extensions.backend_conversation, undefined);
  assert.equal((await createSnapshotProjection(persisted, persisted.view_state, {})).hole.nodes[0].extensions.backend_conversation, undefined);
  assert.deepEqual(persisted.nodes[0].extensions.backend_conversation, source);

  const child = await ask(host, 'child', article.id, 'SEARCH branch', { selected_text: 'selected text', lens: 'example', instruction: 'Keep it concrete' });
  const childSession = child.extensions.backend_conversation;
  assert.equal((await calls()).filter((call) => call.method === 'thread/fork').at(-1).params.cwd, folder.directory);
  assert.notEqual(childSession.sessionId, source.sessionId);
  let turn = (await turns()).at(-1);
  assert.match(JSON.stringify(turn.inheritedHistory), /SEARCH root context/);
  assert.match(turn.input[0].text, /selected text|Keep it concrete/);
  assert.ok(!turn.input[0].text.includes(article.markdown));
  const sibling = await ask(host, 'sibling', article.id, 'Independent sibling');
  assert.notEqual(sibling.extensions.backend_conversation.sessionId, childSession.sessionId);
  assert.doesNotMatch(JSON.stringify((await turns()).at(-1).inheritedHistory), /SEARCH branch/);
  await ask(host, 'grandchild', child.id, 'Descendant question');
  assert.equal((await calls()).filter((call) => call.method === 'thread/fork').at(-1).params.threadId, childSession.sessionId);
  await host.flushSave();
  const reopened = hostFor(await new HttpStore(settings()).loadHole(hole.hole_id));
  await ask(reopened, 'reopen', child.id, 'Ask after reopening');
  assert.equal((await calls()).filter((call) => call.method === 'thread/fork').at(-1).params.threadId, childSession.sessionId);

  const importedBody = '# Imported\nUnique imported parent context ' + '文'.repeat(100000);
  const imported = createHoleFromMarkdown({ markdown: importedBody });
  const importedHost = hostFor(imported);
  const beforeImport = (await turns()).length;
  const [first, second] = await Promise.all([
    ask(importedHost, 'import-one', imported.root_id, 'First imported Ask'),
    ask(importedHost, 'import-two', imported.root_id, 'Second imported Ask'),
  ]);
  const importedTurns = (await turns()).slice(beforeImport);
  assert.equal(importedTurns.length, 2);
  for (const importedTurn of importedTurns) {
    assert.deepEqual(importedTurn.inheritedHistory, []);
    assert.ok(importedTurn.input[0].text.includes(importedBody));
    assert.doesNotMatch(importedTurn.input[0].text, /imported Ask/);
    assert.match(importedTurn.input[1].text, /imported Ask/);
  }
  assert.deepEqual(importedTurns[0].input[0], importedTurns[1].input[0]);
  assert.equal(importedHost.state.nodes.get(imported.root_id).extensions.backend_conversation, undefined);
  assert.notEqual(first.extensions.backend_conversation.sessionId, second.extensions.backend_conversation.sessionId);
  await ask(importedHost, 'import-deeper', first.id, 'Follow up on imported answer');
  assert.equal((await calls()).filter((call) => call.method === 'thread/fork').at(-1).params.threadId, first.extensions.backend_conversation.sessionId);

  const presetAnswer = await ask(host, 'preset-only', article.id, '', { lens: 'deeper', instruction: 'Explain the whole article in greater depth.' });
  assert.ok(presetAnswer.extensions.backend_conversation);
  assert.match((await turns()).at(-1).input[0].text, /Explain the whole article in greater depth/);

  const beforeInvalid = (await turns()).length;
  const unavailable = await generate({ kind: 'ask', question: 'Unusable history' }, { sourceSession: { ...source, sessionId: 'missing-history' } });
  assert.equal(unavailable.error.code, 'conversation_unavailable');
  const mismatch = await generate({ kind: 'ask', question: 'Another backend' }, { sourceSession: { ...source, backend: 'claude' } });
  assert.equal(mismatch.error.code, 'backend_mismatch');
  const rescope = await generate({ kind: 'ask', question: 'Another history store' }, { sourceSession: { ...source, scopeId: 'other-store' } });
  assert.equal(rescope.error.code, 'conversation_unavailable');
  assert.equal((await turns()).length, beforeInvalid);

  const errors = []; host.onEvent = (event) => { if (event.type === 'node_error') errors.push(event); };
  const quickAskProvider = createProvider(settings('gpt-second'), { holeId: hole.hole_id });
  host.quickAskProvider = quickAskProvider;
  await host.handleBrowserEvent({ type: 'branch_request', node_id: 'failed', parent_id: article.id, question: 'SEARCH FAIL ONCE',
    selected_text: 'root context', branch_type: 'selection', quick_ask: true, position: { x: 0, y: 0 } });
  await waitFor(() => errors.length);
  assert.equal(errors.at(-1).code, 'web_search_failed');
  assert.equal(host.state.nodes.get('failed').extensions.backend_conversation, undefined);
  const failedTurn = (await turns()).at(-1);
  const failedThread = failedTurn.threadId;
  assert.equal(failedTurn.model, 'gpt-second');
  assert.ok(failedTurn.input[0].text.endsWith('SEARCH FAIL ONCE\n仅本次回答，不需要广泛搜索，快速简要回答'));
  const failedSession = host.state.nodes.get('failed').extensions.generation.session;
  assert.equal(failedSession?.sessionId, failedThread);
  await host.flushSave();
  const retryHost = hostFor(await new HttpStore(settings()).loadHole(hole.hole_id));
  retryHost.quickAskProvider = quickAskProvider;
  await retryHost.recoverInterruptedAnswers();
  const beforeRetry = (await calls()).length;
  retryHost.handleRetry({ node_id: 'failed' });
  const retried = await waitFor(() => retryHost.state.nodes.get('failed')?.status === 'answered' && retryHost.state.nodes.get('failed'));
  assert.deepEqual(retried.extensions.backend_conversation, failedSession);
  assert.equal(retried.extensions.generation, undefined);
  const continuation = (await turns()).at(-1);
  assert.equal(continuation.threadId, failedThread);
  assert.equal(continuation.model, 'gpt-second');
  assert.deepEqual(continuation.input, [{ type: 'text', text: '继续' }]);
  assert.match(JSON.stringify(continuation.inheritedHistory), /SEARCH FAIL ONCE/);
  assert.equal(retried.origin.question, 'SEARCH FAIL ONCE');
  assert.deepEqual((await calls()).slice(beforeRetry)
    .filter((call) => ['thread/start', 'thread/fork', 'thread/resume'].includes(call.method))
    .map((call) => [call.method, call.params.threadId]), [['thread/resume', failedThread]]);
  await ask(retryHost, 'after-quick', retried.id, 'Ordinary follow-up');
  const followup = (await turns()).at(-1);
  assert.equal(followup.model, 'gpt-fake');
  assert.ok(followup.input[0].text.endsWith('Ordinary follow-up'));
  assert.equal((await calls()).filter((call) => call.method === 'thread/fork').at(-1).params.threadId, failedThread);
  await retryHost.flushSave();
  const beforeCancel = (await turns()).length;
  await retryHost.handleBrowserEvent({ type: 'branch_request', node_id: 'cancelled', parent_id: article.id, question: 'SLOW cancelled', position: { x: 0, y: 0 } });
  await waitFor(async () => (await turns()).length > beforeCancel);
  const cancelledThread = (await turns()).at(-1).threadId;
  await retryHost.handleBrowserEvent({ type: 'delete_node', node_id: 'cancelled' });
  await waitFor(async () => (await calls()).some((call) => call.method === 'turn/interrupt' && call.params.threadId === cancelledThread));
  assert.ok(generationLogs.some(([, entry]) => entry.event === 'cancel_requested'));
  assert.equal(retryHost.state.nodes.has('cancelled'), false);

  await generate({ kind: 'ask', question: 'Image question', attachments: [{ kind: 'image', data_url: image }] });
  assert.equal((await turns()).at(-1).input.find((part) => part.type === 'image').url, image);
  await generate({ kind: 'ask', attachments: [{ kind: 'image', data_url: image }] });
  assert.equal((await turns()).at(-1).input.find((part) => part.type === 'image').url, image);
  const executions = (await calls()).filter((call) => ['thread/start', 'thread/fork'].includes(call.method));
  for (const call of executions) { assert.equal(call.params.ephemeral, false); assert.equal(call.params.approvalPolicy, 'never'); assert.equal(call.params.sandbox, 'danger-full-access'); }
  for (const call of await turns()) { assert.equal(call.approvalPolicy, 'never'); assert.deepEqual(call.sandboxPolicy, { type: 'dangerFullAccess' }); }
  const launch = (await lines(launches)).find((call) => call.args[0] === 'app-server');
  assert.ok(launch.args.includes('model_context_window=1000000'));
  assert.ok(launch.args.includes('model_auto_compact_token_limit=900000'));
  assert.match(launch.args.find((arg) => arg.startsWith('mcp_servers={')), /rabbithole_ego_browser/);
  assert.match(executions.at(-1).params.developerInstructions, /EGO_BROWSER_SKILL_BODY/);
  assert.match(launch.args.find((arg) => arg.startsWith('mcp_servers={')), /rabbithole_haiku_rag/);
  for (const method of ['thread/start', 'thread/fork']) {
    const execution = executions.find((call) => call.method === method);
    assert.match(execution.params.developerInstructions, /EGO_BROWSER_SKILL_BODY/);
    assert.doesNotMatch(execution.params.developerInstructions, /ego-browser skill is the only available skill/);
  }
  assert.equal(await fs.readFile(path.join(home, '.codex/config.toml'), 'utf8'), originalConfig);

  await retryHost.flushSave();
  await bridge?.close(); await startBridge();
  const reloaded = await new HttpStore(settings()).loadHole(hole.hole_id);
  assert.deepEqual(reloaded.nodes.find((node) => node.id === hole.root_id).extensions.backend_conversation, source);
  const restarted = hostFor(reloaded, createProvider(settings('gpt-second')));
  const restartAnswer = await ask(restarted, 'restart', child.id, 'Ask after bridge restart');
  assert.equal(restartAnswer.extensions.backend_conversation.scopeId, source.scopeId);
  assert.equal((await turns()).at(-1).model, 'gpt-second');
  assert.equal((await turns()).at(-1).effort, 'medium');
  assert.match(JSON.stringify((await turns()).at(-1).inheritedHistory), /SEARCH branch/);
  console.log('ok native bridge: create/fork, imported independence, history boundaries, completion, persistence, vision and isolation');
} finally {
  await Promise.allSettled(hosts.map((host) => host.dispose()));
  await bridge?.close(); await fs.rm(tmp, { recursive: true, force: true });
  await haiku.close();
}
