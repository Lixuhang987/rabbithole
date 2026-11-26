/** @protects codex isolation capability contracts. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";

import {
  CodexAppServer,
  codexIsolationArgs,
} from "../../src/node/bridge/agents/codex.js";
import { resolveExecutable } from "../../src/node/bridge/agents/isolation.js";
import { BridgeError } from "../../src/node/bridge/errors.js";
import { assertNoDeletedSubscriptionMechanisms } from "../support/subscription-source-guard.mjs";
import { createHaikuFixture, haikuImage } from "../integration/fixtures/haiku-rag.mjs";
import { receivedPng } from "../support/provider-images.mjs";

const execFileAsync = promisify(execFile);
await assertNoDeletedSubscriptionMechanisms();
const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rabbithole-codex-isolation-"));
const home = path.join(temporaryRoot, "home");
const data = path.join(temporaryRoot, "data");
const cwd = path.join(temporaryRoot, "cwd");
const egoSkill = path.join(home, ".agents/skills/ego-browser/SKILL.md");
const egoExecutable = fileURLToPath(new URL("../integration/fixtures/fake-ego-browser.mjs", import.meta.url));
const haiku = await createHaikuFixture();
await fs.mkdir(path.join(home, ".codex"), { recursive: true, mode: 0o700 });
await fs.mkdir(cwd, { mode: 0o700 });

const localFile = path.join(temporaryRoot, "local-command-input.txt");
const localContent = randomUUID();
await fs.writeFile(localFile, localContent);
const integrationTools = (tools) => tools.map((tool) => tool.name).filter((name) => !["exec_command", "write_stdin", "view_image"].includes(name));
const providerRequests = [];
const providerHeaders = [];
const searchRequests = [];
let searchResponses = 0;
const haikuTurns = new Map();
const haikuSteps = [
  { action: "search_documents", arguments: { query: "青鹭备份时间" } },
  { action: "get_document_outline", arguments: { document_id: "manual", source: "notes" } },
  { action: "get_document_section", arguments: { document_id: "manual", section_id: "sec-backups", revision: "parse-v1", source: "notes", max_items: 1 } },
  { action: "get_document_section", arguments: { document_id: "manual", section_id: "sec-backups", revision: "parse-v1", source: "notes", max_items: 1, cursor: "opaque-next-batch" } },
  { action: "get_document_asset", arguments: { document_id: "manual", asset_id: "img-timing", revision: "parse-v1", source: "notes" } },
];
const stub = http.createServer((req, res) => {
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (chunk) => { raw += chunk; });
  req.on("end", () => {
    if (raw) {
      try {
        const body = JSON.parse(raw);
        if (req.url.endsWith("/alpha/search")) {
          searchRequests.push({ body, authorization: req.headers.authorization });
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ output: "Result [turn0search0]: https://example.com/result", results: [{ type: "text_result", ref_id: "turn0search0", url: "https://example.com/result", title: "Example" }] }));
          return;
        }
        providerRequests.push(body);
        providerHeaders.push(req.headers);
        const localTurn = [...JSON.stringify(body.input).matchAll(/LOCAL-COMMAND:(create|fork)/g)].at(-1)?.[1];
        if (localTurn) {
          const callId = `local-command-${localTurn}`;
          const output = body.input.find((entry) => entry.type === "function_call_output" && entry.call_id === callId)?.output;
          const outputFile = `${localFile}.${localTurn}`;
          const command = `/bin/cat "${localFile}" > "${outputFile}" && /bin/cat "${outputFile}"`;
          const item = output === undefined
            ? { type: "function_call", call_id: callId, name: "exec_command", arguments: JSON.stringify({ cmd: command }) }
            : { type: "message", id: "msg-local-command", role: "assistant", content: [{ type: "output_text", text: String(output).includes(localContent) ? "Local command verified." : String(output) }] };
          const responseId = `resp-local-command-${providerRequests.length}`;
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const event of [
            { type: "response.created", response: { id: responseId } },
            { type: "response.output_item.done", item },
            { type: "response.completed", response: { id: responseId, status: "completed", output: [] } },
          ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          res.end();
          return;
        }
        const localImage = [...JSON.stringify(body.input).matchAll(/LOCAL-IMAGE:(chart|detail|text)/g)].at(-1)?.[1];
        if (localImage) {
          const imagePath = `/docs/${localImage}.png`;
          const received = JSON.stringify(body.input).includes(`Local image source: ${imagePath}`);
          const item = received || localImage === "text"
            ? { type: "message", id: "msg-local", role: "assistant", content: [{ type: "output_text", text: localImage === "text" ? "Text-only answer." : `![Figure](${imagePath})` }] }
            : { type: "function_call", call_id: `local-${localImage}`, namespace: "mcp__rabbithole_document_images", name: "read_image", arguments: JSON.stringify({ path: imagePath }) };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const event of [
            { type: "response.created", response: { id: `resp-local-${providerRequests.length}` } },
            { type: "response.output_item.done", item },
            { type: "response.completed", response: { id: `resp-local-${providerRequests.length}`, status: "completed", output: [] } },
          ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          res.end();
          return;
        }
        if (JSON.stringify(body.input).includes("HAIKU-CHECK")) {
          const turn = JSON.stringify(body.input).match(/HAIKU-CHECK:(create|fork)/)?.[1];
          const step = haikuTurns.get(turn) || 0;
          haikuTurns.set(turn, step + 1);
          const item = step === haikuSteps.length
            ? { type: "message", id: "msg-haiku", role: "assistant", content: [{ type: "output_text", text: "Knowledge base verified: 03:30." }] }
            : { type: "function_call", call_id: `haiku-call-${step}`, namespace: "mcp__rabbithole_haiku_rag", name: haikuSteps[step].action, arguments: JSON.stringify(haikuSteps[step].arguments) };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const event of [
            { type: "response.created", response: { id: `resp-haiku-${providerRequests.length}` } },
            { type: "response.output_item.done", item },
            { type: "response.completed", response: { id: `resp-haiku-${providerRequests.length}`, status: "completed", output: [] } },
          ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          res.end();
          return;
        }
        if (JSON.stringify(body.input).includes("EGO-CHECK")) {
          const received = JSON.stringify(body.input).includes("EGO_TOOL_ROUNDTRIP");
          const item = received
            ? { type: "message", id: "msg-ego", role: "assistant", content: [{ type: "output_text", text: "Browser verified." }] }
            : { type: "function_call", call_id: "ego-call", namespace: "mcp__rabbithole_ego_browser", name: "ego_browser", arguments: JSON.stringify({ action: "run", script: "console.log('EGO_TOOL_ROUNDTRIP')" }) };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const event of [
            { type: "response.created", response: { id: `resp-ego-${providerRequests.length}` } },
            { type: "response.output_item.done", item },
            { type: "response.completed", response: { id: `resp-ego-${providerRequests.length}`, status: "completed", output: [] } },
          ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          res.end();
          return;
        }
        if (JSON.stringify(body.input).includes("FORK-CHECK")) {
          const item = { type: "message", id: "msg-fork", role: "assistant", content: [{ type: "output_text", text: "Fork verified." }] };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const event of [
            { type: "response.created", response: { id: "resp-fork" } },
            { type: "response.output_item.done", item },
            { type: "response.completed", response: { id: "resp-fork", status: "completed", output: [] } },
          ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          res.end();
          return;
        }
        if (body.tools?.some((tool) => tool.type === "namespace" && tool.name === "web")) {
          const n = ++searchResponses;
          const item = n === 1
            ? { type: "function_call", call_id: "search-live-1", namespace: "web", name: "run", arguments: JSON.stringify({ search_query: [{ q: "offline search" }] }) }
            : { type: "message", id: "msg-final", role: "assistant", content: [{ type: "output_text", text: "Found citeturn0search0." }] };
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          for (const event of [
            { type: "response.created", response: { id: `resp-${n}` } },
            { type: "response.output_item.done", item },
            { type: "response.completed", response: { id: `resp-${n}`, status: "completed", output: [] } },
          ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
          res.end();
          return;
        }
      } catch (error) {
        res.writeHead(500, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: error.message } }));
        return;
      }
    }
    res.writeHead(500, { "Content-Type": "application/json" });
    res.end('{"error":{"message":"unexpected offline provider request"}}');
  });
});
await new Promise((resolve, reject) => {
  stub.once("error", reject);
  stub.listen({ port: 0, host: "127.0.0.1" }, () => resolve());
});
const stubPort = stub.address().port;
const providerConfig = [
  'model = "rabbithole-isolation-model"',
  'model_provider = "rabbithole_test"',
  "",
  "[model_providers.rabbithole_test]",
  'name = "Rabbithole isolation test"',
  `base_url = "http://127.0.0.1:${stubPort}/v1"`,
  'env_key = "RABBITHOLE_ISOLATION_KEY"',
  'wire_api = "responses"',
  "requires_openai_auth = false",
  "supports_standalone_web_search = true",
].join("\n");

const baseEnv = {
  ...process.env,
  HOME: home,
  CODEX_HOME: path.join(home, ".codex"),
  RABBITHOLE_DIR: data,
  RABBITHOLE_IMAGE_DIR: path.join(data, "images"),
  RABBITHOLE_ISOLATION_KEY: "offline-test-key",
};
const executable = resolveExecutable("codex", undefined, baseEnv);
assert.ok(executable, "acceptance A/C require an installed codex binary");
const configPath = path.join(baseEnv.CODEX_HOME, "config.toml");
const isolationFixture = '\n[mcp_servers.user_server]\ncommand = "should-never-start"\nenabled = true\n';
await fs.writeFile(configPath, 'web_search = "disabled"\n' + providerConfig + isolationFixture);
await fs.mkdir(baseEnv.RABBITHOLE_IMAGE_DIR, { recursive: true });
for (const name of ["chart", "detail"]) await fs.writeFile(path.join(baseEnv.RABBITHOLE_IMAGE_DIR, `${name}.png`), Buffer.from(haikuImage, "base64"));
const env = baseEnv;
let appServer = new CodexAppServer({
  executable,
  env,
  cwd,
  version: "0.4.0-test",
});

try {
  await appServer.ensureStarted().catch((error) => {
    throw new Error(
      `app-server start failed: ${JSON.stringify({
        protocol: appServer.lastProtocolError,
        modes: appServer.modeList,
      })}`,
      { cause: error }
    );
  });
  let imageSession;
  for (const name of ["chart", "detail", "text"]) {
    const before = providerRequests.length;
    const result = await appServer.turn({ model: "rabbithole-isolation-model", modelImages: name !== "text",
      input: [{ type: "text", text: `LOCAL-IMAGE:${name}` }], instructions: "Reply directly.", reasoningEffort: "medium",
      signal: AbortSignal.timeout(30_000), onDelta() {}, sourceSession: imageSession });
    const requests = providerRequests.slice(before);
    if (name === "text") {
      assert.equal(result.text, "Text-only answer.");
      assert.doesNotMatch(JSON.stringify(requests[0].tools), /read_image/);
    } else {
      assert.equal(result.text, `![Figure](/docs/${name}.png)`);
      assert.match(JSON.stringify(requests.at(-1).input), new RegExp(`Local image source: /docs/${name}\\.png`));
      assert.ok(receivedPng(requests.at(-1).input, haikuImage), "provider receives an input image rather than base64 text");
    }
    imageSession = result.session;
  }
  process.stdout.write("installed Codex: local read_image create/fork and text-only gating verified\n");
  let localSource = null;
  for (const kind of ["create", "fork"]) {
    const beforeLocal = providerRequests.length;
    const result = await appServer.turn({
      model: "rabbithole-isolation-model", input: [{ type: "text", text: `LOCAL-COMMAND:${kind}` }],
      instructions: "Reply directly.", reasoningEffort: "medium", signal: AbortSignal.timeout(10_000), onDelta() {}, sourceSession: localSource,
    });
    assert.equal(result.text, "Local command verified.");
    assert.equal(await fs.readFile(`${localFile}.${kind}`, "utf8"), localContent);
    const localRequests = providerRequests.slice(beforeLocal);
    assert.equal(localRequests.length, 2);
    assert.ok(localRequests[0].tools.some((tool) => tool.name === "exec_command"));
    assert.deepEqual(integrationTools(localRequests[0].tools), [], "search-off generation exposes only local tools");
    assert.doesNotMatch(JSON.stringify(localRequests), /mcp__|tool_search/i);
    localSource = result.session;
  }
  process.stdout.write("installed Codex: local command reads and writes outside the turn directory on create and fork\n");

  await appServer.close();
  await fs.writeFile(configPath, 'web_search = "live"\n' + providerConfig + isolationFixture + '\n[features]\nstandalone_web_search = true\n');
  appServer = new CodexAppServer({ executable, env, cwd, version: "0.4.0-test" });
  await appServer.ensureStarted();
  const searchEvents = [];
  let streamed = "";
  const answer = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "Search offline" }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal,
    onDelta: (text) => { streamed += text; }, onSearch: (event) => searchEvents.push(event),
  });
  assert.deepEqual(searchEvents.map((event) => event.status), ["searching", "completed"]);
  assert.equal(searchRequests.length, 1);
  assert.equal(searchRequests[0].authorization, "Bearer offline-test-key");
  assert.deepEqual(searchRequests[0].body.commands, { search_query: [{ q: "offline search" }] });
  assert.equal(searchRequests[0].body.settings.external_web_access, true);
  assert.equal(answer.text, "Found [Example](<https://example.com/result>).");
  assert.equal(streamed, answer.text);
  assert.deepEqual(integrationTools(providerRequests.at(-1).tools), ["web"]);
  assert.equal(providerRequests.at(-1).tools.find((tool) => tool.name === "web").type, "namespace");
  assert.equal(providerRequests.at(-1).tools.some((tool) => tool.type === "web_search"), false);
  process.stdout.write("native search: alpha/search roundtrip and source citations alongside local tools\n");


  const beforeArticle = providerRequests.length;
  const article = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "IMPORTED-ARTICLE: persistent article." }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {},
    sourceSession: null,
  });
  assert.equal(providerRequests.length, beforeArticle + 1, "article generation invokes the model in a persistent session");
  assert.ok(article.session?.sessionId);
  const rootIdentity = providerHeaders.at(-1)["session-id"];
  const rootCacheKey = providerRequests.at(-1).prompt_cache_key;
  assert.equal(rootIdentity, article.session.sessionId);
  assert.equal(rootCacheKey, rootIdentity);
  await appServer.close();
  await fs.writeFile(configPath, 'web_search = "disabled"\n' + providerConfig + isolationFixture);
  appServer = new CodexAppServer({ executable, env, cwd, version: "0.4.0-test" });
  await appServer.ensureStarted();
  const child = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "FORK-CHECK: first child." }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {},
    sourceSession: article.session,
  });
  assert.equal(child.text, "Fork verified.");
  assert.equal(providerHeaders.at(-1)["session-id"], rootIdentity, "fork reuses root cache session after restart");
  assert.equal(providerRequests.at(-1).prompt_cache_key, rootCacheKey);
  assert.equal(providerHeaders.at(-1)["thread-id"], child.session.sessionId);
  assert.notEqual(child.session.sessionId, article.session.sessionId);
  assert.match(JSON.stringify(providerRequests.at(-1).input), /IMPORTED-ARTICLE/);
  assert.deepEqual(integrationTools(providerRequests.at(-1).tools), [], "fork uses current search-off configuration");
  await appServer.close();
  await fs.writeFile(configPath, 'web_search = "live"\n' + providerConfig + isolationFixture + '\n[features]\nstandalone_web_search = true\n');
  appServer = new CodexAppServer({ executable, env, cwd, version: "0.4.0-test" });
  await appServer.ensureStarted();
  const continued = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "继续" }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {}, resumeSession: child.session,
  });
  assert.deepEqual(continued.session, child.session);
  assert.equal(providerHeaders.at(-1)["thread-id"], child.session.sessionId);
  assert.equal(providerRequests.at(-1).prompt_cache_key, rootCacheKey);
  assert.match(JSON.stringify(providerRequests.at(-1).input), /first child/);
  assert.match(JSON.stringify(providerRequests.at(-1).input), /继续/);
  const descendant = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "FORK-CHECK: descendant." }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {},
    sourceSession: child.session,
  });
  assert.equal(descendant.session.scopeId, article.session.scopeId);
  assert.notEqual(descendant.session.sessionId, child.session.sessionId);
  assert.equal(providerHeaders.at(-1)["session-id"], rootIdentity, "descendant resolves original root after second restart");
  assert.equal(providerHeaders.at(-1)["thread-id"], descendant.session.sessionId);
  assert.equal(providerRequests.at(-1).prompt_cache_key, rootCacheKey);
  assert.match(JSON.stringify(providerRequests.at(-1).input), /first child/);
  assert.match(JSON.stringify(providerRequests.at(-1).input), /Fork verified/);
  assert.deepEqual(integrationTools(providerRequests.at(-1).tools), ["web"], "descendant uses current search-on configuration");
  const sibling = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "FORK-CHECK: sibling." }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {}, sourceSession: article.session,
  });
  assert.notEqual(sibling.session.sessionId, child.session.sessionId);
  assert.equal(providerHeaders.at(-1)["session-id"], rootIdentity);
  assert.equal(providerHeaders.at(-1)["thread-id"], sibling.session.sessionId);
  assert.equal(providerRequests.at(-1).prompt_cache_key, rootCacheKey);
  assert.doesNotMatch(JSON.stringify(providerRequests.at(-1).input), /first child/);
  process.stdout.write("persistent article: model completion; restart fork: inherited article and child answer\n");

  await appServer.close();
  await fs.mkdir(path.dirname(egoSkill), { recursive: true });
  await fs.writeFile(egoSkill, "---\nname: ego-browser\ndescription: Browse with Ego.\n---\n\nEGO_SKILL_INSTRUCTIONS\n");
  const otherSkill = path.join(home, ".agents/skills/unrelated-skill/SKILL.md");
  await fs.mkdir(path.dirname(otherSkill), { recursive: true });
  await fs.writeFile(otherSkill, "---\nname: unrelated-skill\ndescription: UNRELATED_SKILL_DESCRIPTION\n---\nUNRELATED_SKILL_BODY\n");
  await fs.writeFile(configPath, 'web_search = "disabled"\n' + providerConfig + isolationFixture);
  appServer = new CodexAppServer({ executable, env: { ...env, RABBITHOLE_BRIDGE_EGO_BIN: egoExecutable }, cwd, version: "0.4.0-test" });
  await appServer.ensureStarted();
  const beforeEgo = providerRequests.length;
  const egoAnswer = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "EGO-CHECK: browse using the selected skill." }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {},
    sourceSession: article.session,
  });
  assert.equal(egoAnswer.text, "Browser verified.");
  const egoRequests = providerRequests.slice(beforeEgo);
  assert.equal(egoRequests.length, 2, "installed Codex completes the MCP browser round trip");
  assert.match(JSON.stringify(egoRequests[0].input), /EGO_SKILL_INSTRUCTIONS/);
  assert.equal(/UNRELATED_SKILL_(?:DESCRIPTION|BODY)/.test(JSON.stringify(egoRequests)), false);
  const egoTools = egoRequests.flatMap((request) => [...(request.tools || []), ...(request.input.find((item) => item.type === "additional_tools")?.tools || [])]);
  const egoToolNames = egoTools.map((tool) => tool.name);
  const egoNamespace = egoTools.find((tool) => tool.name === "mcp__rabbithole_ego_browser");
  assert.deepEqual(egoNamespace?.tools?.map((tool) => tool.name), ["ego_browser"], JSON.stringify(egoToolNames));
  assert.ok(egoToolNames.includes("exec_command"));
  assert.equal(egoToolNames.some((name) => /user_server/.test(name)), false);
  assert.match(JSON.stringify(egoRequests[1].input), /EGO_TOOL_ROUNDTRIP/);
  assert.equal(await fs.readFile(configPath, "utf8"), 'web_search = "disabled"\n' + providerConfig + isolationFixture);
  process.stdout.write(`ego-browser: one skill, no user MCP, article fork tool round trip; tools=${JSON.stringify(egoToolNames)}\n`);

  await appServer.close();
  appServer = new CodexAppServer({ executable, env: { ...env, RABBITHOLE_BRIDGE_EGO_BIN: egoExecutable, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: haiku.url }, cwd, version: "test" });
  await appServer.ensureStarted();
  for (const sourceSession of [null, article.session]) {
    const beforeHaiku = providerRequests.length;
    const result = await appServer.turn({
      model: "rabbithole-isolation-model", input: [{ type: "text", text: `HAIKU-CHECK:${sourceSession ? "fork" : "create"}: study the complete Backups section and its figure.` }],
      instructions: "Reply directly.", reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {}, sourceSession,
    });
    assert.equal(result.text, "Knowledge base verified: 03:30.");
    const requests = providerRequests.slice(beforeHaiku);
    assert.equal(requests.length, haikuSteps.length + 1, "installed Codex reads the directory, every section batch and the figure directly");
    assert.match(JSON.stringify(requests[1].input), /HAIKU_TOOL_ROUNDTRIP/);
    assert.match(JSON.stringify(requests[2].input), /parse-v1/);
    assert.match(JSON.stringify(requests[3].input), /opaque-next-batch/);
    assert.match(JSON.stringify(requests[4].input), /img-timing/);
    assert.ok(JSON.stringify(requests.at(-1).input).includes(haikuImage), "upstream figure bytes reach the native model context");
    const calls = haiku.calls.filter((message) => message.method === "tools/call").slice(-haikuSteps.length);
    assert.deepEqual(calls.map(({ params }) => ({ action: params.name, arguments: params.arguments })), haikuSteps);
    const tools = requests.flatMap((request) => [...(request.tools || []), ...(request.input.find((item) => item.type === "additional_tools")?.tools || [])]);
    const nativeTools = tools.find((tool) => tool.name === "mcp__rabbithole_haiku_rag")?.tools;
    assert.ok(nativeTools.some((tool) => tool.name === "get_document_section" && tool.parameters.required.includes("revision")));
    assert.ok(nativeTools.some((tool) => tool.name === "get_document_asset"));
    assert.equal(nativeTools.some((tool) => tool.name === "delete_document"), false);
    assert.deepEqual(tools.find((tool) => tool.name === "mcp__rabbithole_ego_browser")?.tools?.map((tool) => tool.name), ["ego_browser"]);
    assert.ok(tools.some((tool) => tool.name === "exec_command"));
    assert.equal(tools.some((tool) => /user_server/.test(tool.name)), false);
    assert.doesNotMatch(JSON.stringify(requests), /UNRELATED_SKILL_(?:DESCRIPTION|BODY)/);
    if (sourceSession) assert.notEqual(result.session.sessionId, sourceSession.sessionId);
  }
  await appServer.close();
  assert.equal(await fs.readFile(configPath, "utf8"), 'web_search = "disabled"\n' + providerConfig + isolationFixture);
  process.stdout.write("haiku.rag: revisioned section continuation and figure bytes reach installed Codex on create and legacy article fork; Ego coexists\n");

  appServer = new CodexAppServer({ executable, env: { ...env, RABBITHOLE_BRIDGE_HAIKU_RAG_URL: "http://127.0.0.1:1/mcp" }, cwd, version: "test" });
  await assert.rejects(async () => {
    await appServer.ensureStarted();
    await appServer.turn({ model: "rabbithole-isolation-model", input: [{ type: "text", text: "Read a chapter from the unavailable knowledge base." }],
      instructions: "Reply directly.", reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {} });
  }, (error) => error instanceof BridgeError && error.code === "turn_failed" && error.statusCode === 503 && /haiku\.rag/.test(error.message) && /Settings.*Integrations/.test(error.message));
  await appServer.close();
  process.stdout.write("haiku.rag: an unavailable required HTTP service reports the integration recovery action\n");

  const started = process.hrtime.bigint();
  const mcp = await execFileAsync(executable, ["mcp", ...codexIsolationArgs(), "-c", 'mcp_servers={"user_server"={enabled=false}}', "list", "--json"], {
    cwd,
    env,
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
  });
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  const mcpList = JSON.parse(mcp.stdout);
  assert.equal(mcpList.length, 1);
  assert.equal(mcpList[0].enabled, false);
  assert.ok(elapsedMs < 1000, `private Codex MCP list took ${elapsedMs.toFixed(1)}ms`);
  const cachePath = path.join(data, "codex-models.json");
  const cacheExists = await fs.access(cachePath).then(() => true, () => false);
  assert.equal(cacheExists, false);
  await appServer.close();
  const builtinConfig = 'model = "rabbithole-isolation-model"\nmodel_provider = "openai"\nweb_search = "disabled"\n'
    + `openai_base_url = "http://127.0.0.1:${stubPort}/builtin/v1"\n`;
  await fs.writeFile(configPath, builtinConfig);
  await fs.writeFile(path.join(baseEnv.CODEX_HOME, "auth.json"), JSON.stringify({ OPENAI_API_KEY: "offline-test-key" }));
  appServer = new CodexAppServer({ executable, env, cwd, version: "0.4.0-test" });
  await appServer.ensureStarted();
  const builtinRoot = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "FORK-CHECK: builtin root." }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {},
  });
  const builtinChild = await appServer.turn({
    model: "rabbithole-isolation-model", input: [{ type: "text", text: "FORK-CHECK: builtin child." }], instructions: "Reply directly.",
    reasoningEffort: "medium", signal: new AbortController().signal, onDelta() {}, sourceSession: builtinRoot.session,
  });
  assert.equal(providerHeaders.at(-1)["session-id"], builtinRoot.session.sessionId);
  assert.equal(providerHeaders.at(-1)["thread-id"], builtinChild.session.sessionId);
  assert.equal(providerRequests.at(-1).prompt_cache_key, builtinRoot.session.sessionId);
  assert.equal(providerHeaders.at(-1).authorization, "Bearer offline-test-key");
  assert.equal(await fs.readFile(configPath, "utf8"), builtinConfig);
  process.stdout.write("builtin OpenAI: private runtime endpoint, independent fork and shared cache identity\n");
  const articlePrefix = "Source article:\n# Imported fixture\nEnd of source article.";
  const importedAsk = (text, sourceSession) => appServer.turn({
    model: "rabbithole-isolation-model", reasoningEffort: "medium", instructions: "Reply directly.",
    input: [...(sourceSession ? [] : [{ type: "text", text: articlePrefix }]), { type: "text", text }],
    articlePrefix: sourceSession ? undefined : articlePrefix, sourceSession, signal: AbortSignal.timeout(30_000), onDelta() {},
  });
  const firstImport = await importedAsk("FORK-CHECK: first independent Ask.");
  const importKey = providerRequests.at(-1).prompt_cache_key;
  assert.notEqual(importKey, firstImport.session.sessionId);
  assert.equal(providerHeaders.at(-1)["session-id"], importKey);
  const message = providerRequests.at(-1).input.find((item) => item.role === "user" && item.content.some((part) => part.text === articlePrefix));
  assert.deepEqual(message.content, [{ type: "input_text", text: articlePrefix }, { type: "input_text", text: "FORK-CHECK: first independent Ask." }]);
  await appServer.close();
  appServer = new CodexAppServer({ executable, env, cwd, version: "0.4.0-test" });
  await appServer.ensureStarted();
  const secondImport = await importedAsk("FORK-CHECK: second independent Ask.");
  assert.notEqual(firstImport.session.sessionId, secondImport.session.sessionId);
  assert.equal(providerRequests.at(-1).prompt_cache_key, importKey);
  assert.doesNotMatch(JSON.stringify(providerRequests.at(-1).input), /first independent Ask/);
  await importedAsk("FORK-CHECK: fork an imported Ask after restart.", firstImport.session);
  assert.equal(providerRequests.at(-1).prompt_cache_key, importKey);
  assert.match(JSON.stringify(providerRequests.at(-1).input), /first independent Ask/);
  process.stdout.write(
      `acceptance C mcp=${JSON.stringify(mcpList)} elapsed_ms=${elapsedMs.toFixed(1)} `
    + `cache_exists=${cacheExists} source_guard=clean\n`
  );
} finally {
  await appServer.close();
  await new Promise((resolve) => stub.close(resolve));
  await haiku.close();
  await fs.rm(temporaryRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

process.stdout.write("codex isolation ok\n");
