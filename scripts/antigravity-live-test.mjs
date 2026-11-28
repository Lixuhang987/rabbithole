import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const testFile = path.join(root, "test/integration/antigravity-backend.test.mjs");
const child = spawn(process.execPath, ["--test", testFile], {
  cwd: root,
  env: { ...process.env, RABBITHOLE_TEST_AGY_LIVE: "1" },
  stdio: "inherit",
});
child.once("error", (error) => { process.stderr.write(`${error.stack || error.message}\n`); process.exit(1); });
child.once("exit", (code, signal) => { process.exit(signal ? 1 : (code ?? 1)); });
