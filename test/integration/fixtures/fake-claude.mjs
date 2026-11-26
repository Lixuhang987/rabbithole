#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const args = process.argv.slice(2);
const option = (name) => args[args.indexOf(name) + 1];
const send = (value) => process.stdout.write(`${JSON.stringify(value)}\n`);
const log = (value) => fs.appendFileSync(process.env.FAKE_CLAUDE_RECORD, `${JSON.stringify(value)}\n`);
const parentId = args.includes('--resume') ? option('--resume') : null;
const sessionId = args.includes('--session-id') ? option('--session-id') : parentId;
const configDirectory = process.env.CLAUDE_CONFIG_DIR;
const history = (id) => path.join(configDirectory, `${id}.json`);

if (args[0] === 'auth') {
  send({ loggedIn: true, authMethod: 'oauth_token', configDirectory });
  process.exit(0);
}
if (args[0] === '--version') { process.stdout.write('2.1.331 (Claude Code)\n'); process.exit(0); }
if (parentId && !fs.existsSync(history(parentId))) {
  process.stderr.write(`No conversation found with session ID: ${parentId}\n`);
  send({ type: 'result', subtype: 'error_during_execution', is_error: true });
  process.exit(1);
}

let servers = {};
for await (const line of readline.createInterface({ input: process.stdin })) {
  const packet = JSON.parse(line);
  const request = packet.request;
  if (packet.type === 'control_request') {
    let response;
    if (request.subtype === 'initialize') response = { models: [
      { value: 'sonnet', displayName: 'Sonnet', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
      { value: 'haiku', displayName: 'Haiku', supportsEffort: false },
    ] };
    if (request.subtype === 'mcp_set_servers') {
      servers = request.servers;
      response = { added: Object.keys(servers), removed: [], errors: {} };
    }
    if (request.subtype === 'mcp_status') response = { mcpServers: Object.keys(servers).map((name) => ({ name, status: 'connected', tools: [] })) };
    send({ type: 'control_response', response: { request_id: packet.request_id, subtype: 'success', response } });
    continue;
  }
  if (packet.type !== 'user') continue;
  const parts = packet.message.content;
  const prompt = parts.find((part) => part.type === 'text').text;
  const inherited = parentId ? JSON.parse(fs.readFileSync(history(parentId), 'utf8')) : [];
  const instructions = fs.readFileSync(option('--system-prompt-file'), 'utf8');
  log({ args, cwd: process.cwd(), sessionId, parentId, parts, inherited, servers, instructions });
  if (process.env.FAKE_CLAUDE_PROVIDER_REQUESTS === '1') {
    const response = await fetch(`${process.env.ANTHROPIC_BASE_URL}/v1/messages?beta=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Claude-Code-Session-Id': sessionId,
        'X-Api-Key': process.env.ANTHROPIC_API_KEY },
      body: JSON.stringify({ system: [{ type: 'text', text: instructions, cache_control: { type: 'ephemeral' } }],
        messages: [{ role: 'user', content: parts }],
        metadata: { user_id: JSON.stringify({ device_id: 'fixture-device', session_id: sessionId }) } }),
    });
    if (!response.ok) process.exit(1);
    await response.text();
  }
  const event = (type, value) => send({ type, session_id: sessionId, ...value });
  const stream = (value) => event('stream_event', { parent_tool_use_id: null, event: value });
  const delta = (text) => stream({ type: 'content_block_delta', delta: { type: 'text_delta', text } });
  if (prompt.includes('AUTH_TEST')) {
    event('assistant', { error: 'authentication_failed' });
    event('result', { subtype: 'success', is_error: true, stop_reason: 'stop_sequence', result: 'PRIVATE_GATEWAY_ERROR' });
    process.exitCode = 1;
    break;
  }
  fs.writeFileSync(history(sessionId), JSON.stringify([...inherited, prompt]));
  delta('# Claude');
  if (prompt.includes('STOP_TEST')) {
    process.once('SIGTERM', () => { log({ cancelled: sessionId }); process.exit(143); });
    await new Promise(() => setInterval(() => {}, 1000));
  }
  if (prompt.includes('EOF_TEST')) process.exit(0);
  stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'PRIVATE_THINKING' } });
  stream({ type: 'content_block_start', content_block: { type: 'tool_use', name: 'WebSearch', id: 'search-1' } });
  event('user', { message: { content: [{ type: 'tool_result', tool_use_id: 'search-1' }] } });
  delta('\n\nAnswer.');
  event('result', { subtype: 'success', is_error: false, stop_reason: 'end_turn', result: '# Claude\n\nAnswer.',
    usage: { input_tokens: 2, output_tokens: 3, cache_read_input_tokens: 5 } });
}
