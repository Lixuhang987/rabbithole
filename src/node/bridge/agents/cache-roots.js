import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { bridgeDirectory } from "../token.js";

export const CACHE_ROOT_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;
const FILE_ID = /^[a-zA-Z0-9_-]{1,128}$/;

export function articleCacheRoot(scopeId, articlePrefix) {
  const digest = createHash("sha256").update("rabbithole-article-cache-v1\0").update(scopeId).update("\0").update(articlePrefix).digest("hex");
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

export class PersistedCacheRoots {
  constructor(env, backend) {
    this.directory = path.resolve(bridgeDirectory(env), `${backend}-cache-roots`);
  }

  async get(scopeId, sessionId) {
    if (!FILE_ID.test(scopeId) || !FILE_ID.test(sessionId)) return;
    const root = await fs.readFile(path.join(this.directory, scopeId, sessionId), "utf8").catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return "";
    });
    return CACHE_ROOT_ID.test(root) ? root : undefined;
  }

  async set(scopeId, sessionId, root) {
    if (!FILE_ID.test(scopeId) || !FILE_ID.test(sessionId)) throw new Error("Invalid cache lineage reference.");
    const directory = path.join(this.directory, scopeId);
    await fs.mkdir(directory, { recursive: true, mode: 0o700 });
    await fs.writeFile(path.join(directory, sessionId), root, { flag: "wx", mode: 0o600 });
  }
}
