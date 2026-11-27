#!/usr/bin/env node
import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

const args = process.argv.slice(2);
const home = process.env.GEMINI_HOME || path.join(process.env.HOME, ".gemini");
const conversations = path.join(home, "antigravity-cli", "conversations");
const record = async (value) => process.env.FAKE_ANTIGRAVITY_RECORD
  ? fs.appendFile(process.env.FAKE_ANTIGRAVITY_RECORD, JSON.stringify(value) + "\n") : undefined;
const id = () => `conv-${randomUUID().replaceAll("-", "")}`;

if (args[0] === "models") {
  console.log("gemini-test-medium        Gemini Test (Medium)");
  console.log("gemini-test-high          Gemini Test (High)");
  process.exit(0);
}

if (args[0] === "--conversation") {
  const source = args[1];
  await fs.mkdir(conversations, { recursive: true });
  process.stdout.write("Antigravity conversation ready\r\n");
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", async (value) => {
    if (!value.includes("/fork")) return;
    const child = id();
    await fs.writeFile(path.join(conversations, `${child}.db`), "fixture");
    await record({ mode: "fork", source, child });
    process.stdout.write(`Forked conversation ${child}\r\n`);
    setTimeout(() => process.exit(0), 10);
  });
  await new Promise(() => {});
}

if (args.includes("--input-format")) {
  const conversationFlag = args.indexOf("--conversation");
  const conversation = conversationFlag >= 0 ? args[conversationFlag + 1] : id();
  process.stdin.setEncoding("utf8");
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  const prompt = JSON.parse(input.trim()).message.content;
  const mcpPath = path.join(process.cwd(), ".agents", "mcp_config.json");
  const mcpConfig = await fs.readFile(mcpPath, "utf8").then(JSON.parse, () => null);
  await record({ mode: "generate", conversation, args, cwd: process.cwd(), geminiHome: process.env.GEMINI_HOME, prompt, mcpConfig });
  const response = `# Antigravity\n\nAnswer: ${prompt.includes("CHILD") ? "CHILD" : "ROOT"}`;
  console.log(JSON.stringify({ event: "init", conversation_id: conversation, init: {} }));
  console.log(JSON.stringify({ event: "step_update", step_update: { conversation_id: conversation, step_type: "agent_response", text_delta: response } }));
  console.log(JSON.stringify({ event: "result", result: { conversation_id: conversation, status: "SUCCESS", response, usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } }));
  process.exit(0);
}

process.exit(2);
