import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Pass2Response } from "../core/prompts.js";
import { Pass2ResponseSchema } from "../core/prompts.js";
import {
  type AtlasIndex,
  AtlasIndexSchema,
  type AtlasLayout,
  AtlasLayoutSchema,
  type AtlasManifest,
  AtlasManifestSchema,
  type AtlasOverrides,
  AtlasOverridesSchema,
  type AtlasRules,
  AtlasRulesSchema,
  type ConceptConsolidation,
  ConceptConsolidationSchema,
  emptyManifest,
  emptyOverrides,
  emptyRules,
  type FeedbackRecord,
  FeedbackRecordSchema,
  type FrontierBriefingResponse,
  FrontierBriefingResponseSchema,
  type HoleDigestFile,
  HoleDigestFileSchema,
  type RawHoleDocument,
  type SubTerritorySynthesis,
  SubTerritorySynthesisSchema,
} from "../core/schema.js";

export interface LoadedLibrary {
  holes: RawHoleDocument[];
  folderNames: Map<string, string>;
}

async function readJsonFile(filePath: string): Promise<unknown | null> {
  try {
    const raw = await fs.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw error;
  }
}

async function writeJsonAtomic(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  try {
    await fs.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await fs.rename(tempPath, filePath);
  } finally {
    await fs.rm(tempPath, { force: true }).catch(() => {});
  }
}

export function resolveRabbitholeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.RABBITHOLE_DIR?.trim();
  if (override) return path.resolve(override);
  return path.join(env.HOME || os.homedir(), ".rabbithole");
}

export class AtlasStore {
  readonly rabbitholeDir: string;
  readonly documentsDir: string;
  readonly foldersDir: string;
  readonly atlasDir: string;
  readonly digestsDir: string;

  constructor(rabbitholeDir: string = resolveRabbitholeDir()) {
    this.rabbitholeDir = path.resolve(rabbitholeDir);
    this.documentsDir = path.join(this.rabbitholeDir, "documents");
    this.foldersDir = path.join(this.rabbitholeDir, "folders");
    this.atlasDir = path.join(this.rabbitholeDir, "atlas");
    this.digestsDir = path.join(this.atlasDir, "digests");
  }

  /** Strictly read-only load of all persisted Rabbithole documents and folder names. */
  async loadLibrary(): Promise<LoadedLibrary> {
    const folderNames = new Map<string, string>();
    const folderEntries = await fs.readdir(this.foldersDir, { withFileTypes: true }).catch(() => []);
    for (const entry of folderEntries) {
      if (!entry.isDirectory()) continue;
      const meta = (await readJsonFile(path.join(this.foldersDir, entry.name, "folder.json"))) as {
        name?: string;
      } | null;
      if (meta && typeof meta.name === "string" && meta.name.trim()) {
        folderNames.set(entry.name, meta.name.trim());
      }
    }

    const docEntries = await fs.readdir(this.documentsDir, { withFileTypes: true }).catch(() => []);
    const holes: RawHoleDocument[] = [];
    for (const entry of docEntries) {
      if (!entry.isDirectory()) continue;
      const raw = (await readJsonFile(
        path.join(this.documentsDir, entry.name, "hole.json"),
      )) as RawHoleDocument | null;
      if (!raw || typeof raw.hole_id !== "string" || !Array.isArray(raw.nodes)) continue;
      holes.push(raw);
    }

    holes.sort(
      (a, b) =>
        String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")) ||
        a.hole_id.localeCompare(b.hole_id),
    );
    return { holes, folderNames };
  }

  async loadManifest(): Promise<AtlasManifest> {
    const raw = await readJsonFile(path.join(this.atlasDir, "manifest.json"));
    if (!raw) return emptyManifest();
    const parsed = AtlasManifestSchema.safeParse(raw);
    return parsed.success ? parsed.data : emptyManifest();
  }

  async saveManifest(manifest: AtlasManifest): Promise<void> {
    const validated = AtlasManifestSchema.parse(manifest);
    await writeJsonAtomic(path.join(this.atlasDir, "manifest.json"), validated);
  }

  async loadHoleDigest(holeId: string): Promise<HoleDigestFile | null> {
    const safeId = holeId.replace(/[^a-zA-Z0-9_-]/g, "_");
    const raw = await readJsonFile(path.join(this.digestsDir, `${safeId}.json`));
    if (!raw) return null;
    const parsed = HoleDigestFileSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async saveHoleDigest(digest: HoleDigestFile): Promise<void> {
    const validated = HoleDigestFileSchema.parse(digest);
    const safeId = validated.hole_id.replace(/[^a-zA-Z0-9_-]/g, "_");
    await writeJsonAtomic(path.join(this.digestsDir, `${safeId}.json`), validated);
  }

  async loadAllDigests(): Promise<HoleDigestFile[]> {
    const entries = await fs.readdir(this.digestsDir, { withFileTypes: true }).catch(() => []);
    const out: HoleDigestFile[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const raw = await readJsonFile(path.join(this.digestsDir, entry.name));
      if (!raw) continue;
      const parsed = HoleDigestFileSchema.safeParse(raw);
      if (parsed.success) out.push(parsed.data);
    }
    return out.sort((a, b) => a.hole_id.localeCompare(b.hole_id));
  }

  async loadPass2Cache(): Promise<{ signature: string; response: Pass2Response } | null> {
    const raw = (await readJsonFile(path.join(this.atlasDir, "pass2.json"))) as {
      signature?: string;
      response?: unknown;
    } | null;
    if (!raw || typeof raw.signature !== "string") return null;
    const parsed = Pass2ResponseSchema.safeParse(raw.response);
    return parsed.success ? { signature: raw.signature, response: parsed.data } : null;
  }

  async savePass2Cache(signature: string, response: Pass2Response): Promise<void> {
    const validated = Pass2ResponseSchema.parse(response);
    await writeJsonAtomic(path.join(this.atlasDir, "pass2.json"), { signature, response: validated });
  }

  async pruneOrphanDigests(validHoleIds: Set<string>): Promise<string[]> {
    const entries = await fs.readdir(this.digestsDir, { withFileTypes: true }).catch(() => []);
    const removed: string[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const holeId = entry.name.slice(0, -5);
      if (!validHoleIds.has(holeId)) {
        await fs.rm(path.join(this.digestsDir, entry.name), { force: true }).catch(() => {});
        removed.push(holeId);
      }
    }
    return removed;
  }

  async loadConsolidationCache(): Promise<{ signature: string; response: ConceptConsolidation } | null> {
    const raw = (await readJsonFile(path.join(this.atlasDir, "consolidation.json"))) as {
      signature?: string;
      response?: unknown;
    } | null;
    if (!raw || typeof raw.signature !== "string") return null;
    const parsed = ConceptConsolidationSchema.safeParse(raw.response);
    return parsed.success ? { signature: raw.signature, response: parsed.data } : null;
  }

  async saveConsolidationCache(signature: string, response: ConceptConsolidation): Promise<void> {
    const validated = ConceptConsolidationSchema.parse(response);
    await writeJsonAtomic(path.join(this.atlasDir, "consolidation.json"), {
      signature,
      response: validated,
    });
  }

  async loadSubTerritoryCache(): Promise<{
    signature: string;
    response: SubTerritorySynthesis[];
  } | null> {
    const raw = (await readJsonFile(path.join(this.atlasDir, "pass2-sub.json"))) as {
      signature?: string;
      response?: unknown[];
    } | null;
    if (!raw || typeof raw.signature !== "string" || !Array.isArray(raw.response)) return null;
    const parsedList: SubTerritorySynthesis[] = [];
    for (const item of raw.response) {
      const parsed = SubTerritorySynthesisSchema.safeParse(item);
      if (!parsed.success) return null;
      parsedList.push(parsed.data);
    }
    return { signature: raw.signature, response: parsedList };
  }

  async saveSubTerritoryCache(signature: string, response: SubTerritorySynthesis[]): Promise<void> {
    const validated = response.map((r) => SubTerritorySynthesisSchema.parse(r));
    await writeJsonAtomic(path.join(this.atlasDir, "pass2-sub.json"), {
      signature,
      response: validated,
    });
  }

  async loadFrontierBriefingCache(): Promise<{
    signature: string;
    response: FrontierBriefingResponse;
  } | null> {
    const raw = (await readJsonFile(path.join(this.atlasDir, "frontiers-pass2.json"))) as {
      signature?: string;
      response?: unknown;
    } | null;
    if (!raw || typeof raw.signature !== "string") return null;
    const parsed = FrontierBriefingResponseSchema.safeParse(raw.response);
    return parsed.success ? { signature: raw.signature, response: parsed.data } : null;
  }

  async saveFrontierBriefingCache(signature: string, response: FrontierBriefingResponse): Promise<void> {
    const validated = FrontierBriefingResponseSchema.parse(response);
    await writeJsonAtomic(path.join(this.atlasDir, "frontiers-pass2.json"), {
      signature,
      response: validated,
    });
  }

  async loadIndex(): Promise<AtlasIndex | null> {
    const raw = await readJsonFile(path.join(this.atlasDir, "index.json"));
    if (!raw) return null;
    const parsed = AtlasIndexSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async saveIndex(index: AtlasIndex): Promise<void> {
    const validated = AtlasIndexSchema.parse(index);
    await writeJsonAtomic(path.join(this.atlasDir, "index.json"), validated);
  }

  async loadLayout(): Promise<AtlasLayout | null> {
    const raw = await readJsonFile(path.join(this.atlasDir, "layout.json"));
    if (!raw) return null;
    const parsed = AtlasLayoutSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async saveLayout(layout: AtlasLayout): Promise<void> {
    const validated = AtlasLayoutSchema.parse(layout);
    await writeJsonAtomic(path.join(this.atlasDir, "layout.json"), validated);
  }

  async loadOverrides(): Promise<AtlasOverrides> {
    const raw = await readJsonFile(path.join(this.atlasDir, "overrides.json"));
    if (!raw) return emptyOverrides();
    const parsed = AtlasOverridesSchema.safeParse(raw);
    return parsed.success ? parsed.data : emptyOverrides();
  }

  async saveOverrides(overrides: AtlasOverrides): Promise<void> {
    const validated = AtlasOverridesSchema.parse(overrides);
    await writeJsonAtomic(path.join(this.atlasDir, "overrides.json"), validated);
  }

  async loadRules(): Promise<AtlasRules> {
    const raw = await readJsonFile(path.join(this.atlasDir, "atlas-rules.json"));
    if (!raw) return emptyRules();
    const parsed = AtlasRulesSchema.safeParse(raw);
    return parsed.success ? parsed.data : emptyRules();
  }

  async saveRules(rules: AtlasRules): Promise<void> {
    const validated = AtlasRulesSchema.parse(rules);
    await writeJsonAtomic(path.join(this.atlasDir, "atlas-rules.json"), validated);
  }

  async appendFeedbackRecord(record: FeedbackRecord): Promise<void> {
    const validated = FeedbackRecordSchema.parse(record);
    await fs.mkdir(this.atlasDir, { recursive: true });
    await fs.appendFile(
      path.join(this.atlasDir, "feedback-evals.jsonl"),
      `${JSON.stringify(validated)}\n`,
      "utf8",
    );
  }

  async loadFeedbackRecords(limit = 50): Promise<FeedbackRecord[]> {
    const filePath = path.join(this.atlasDir, "feedback-evals.jsonl");
    const raw = await fs.readFile(filePath, "utf8").catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return "";
      throw err;
    });
    if (!raw.trim()) return [];
    const records: FeedbackRecord[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      try {
        const parsed = FeedbackRecordSchema.safeParse(JSON.parse(line));
        if (parsed.success) records.push(parsed.data);
      } catch {
        // Ignore malformed historical line safely
      }
    }
    return records.slice(-limit).reverse();
  }
}
