import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  type AtlasIndex,
  AtlasIndexSchema,
  type AtlasLayout,
  AtlasLayoutSchema,
  type AtlasManifest,
  AtlasManifestSchema,
  type AtlasModelConfig,
  AtlasModelConfigSchema,
  type AtlasOverrides,
  AtlasOverridesSchema,
  type AtlasRules,
  AtlasRulesSchema,
  type ConceptConsolidation,
  ConceptConsolidationSchema,
  type Continent,
  ContinentSchema,
  type ContinentSourceRef,
  type DagPass2Response,
  DagPass2ResponseSchema,
  defaultAtlasModelConfig,
  emptyManifest,
  emptyOverrides,
  emptyRules,
  type FeedbackRecord,
  FeedbackRecordSchema,
  type FrontierBriefingResponse,
  FrontierBriefingResponseSchema,
  type HoleDigestFile,
  HoleDigestFileSchema,
  type ModuleSpineResponse,
  ModuleSpineResponseSchema,
  type RawHoleDocument,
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
  readonly continentsDir: string;

  constructor(rabbitholeDir: string = resolveRabbitholeDir()) {
    this.rabbitholeDir = path.resolve(rabbitholeDir);
    this.documentsDir = path.join(this.rabbitholeDir, "documents");
    this.foldersDir = path.join(this.rabbitholeDir, "folders");
    this.atlasDir = path.join(this.rabbitholeDir, "atlas");
    this.digestsDir = path.join(this.atlasDir, "digests");
    this.continentsDir = path.join(this.atlasDir, "continents");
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

  async loadDagPass2Cache(): Promise<{ signature: string; response: DagPass2Response } | null> {
    const raw = (await readJsonFile(path.join(this.atlasDir, "pass2-dag.json"))) as {
      signature?: string;
      response?: unknown;
    } | null;
    if (!raw || typeof raw.signature !== "string") return null;
    const parsed = DagPass2ResponseSchema.safeParse(raw.response);
    return parsed.success ? { signature: raw.signature, response: parsed.data } : null;
  }

  async saveDagPass2Cache(signature: string, response: DagPass2Response): Promise<void> {
    const validated = DagPass2ResponseSchema.parse(response);
    await writeJsonAtomic(path.join(this.atlasDir, "pass2-dag.json"), { signature, response: validated });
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

  async loadModuleSpinesCache(): Promise<{
    signature: string;
    response: ModuleSpineResponse;
  } | null> {
    const raw = (await readJsonFile(path.join(this.atlasDir, "pass2-spines.json"))) as {
      signature?: string;
      response?: unknown;
    } | null;
    if (!raw || typeof raw.signature !== "string") return null;
    const parsed = ModuleSpineResponseSchema.safeParse(raw.response);
    return parsed.success ? { signature: raw.signature, response: parsed.data } : null;
  }

  async saveModuleSpinesCache(signature: string, response: ModuleSpineResponse): Promise<void> {
    const validated = ModuleSpineResponseSchema.parse(response);
    await writeJsonAtomic(path.join(this.atlasDir, "pass2-spines.json"), {
      signature,
      response: validated,
    });
  }

  async loadContinent(id: string): Promise<Continent | null> {
    const safeId = id.replace(/[^\p{Script=Han}a-zA-Z0-9_-]/gu, "_");
    const raw = await readJsonFile(path.join(this.continentsDir, `${safeId}.json`));
    if (!raw) return null;
    const parsed = ContinentSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  }

  async saveContinent(continent: Continent): Promise<void> {
    const validated = ContinentSchema.parse(continent);
    const safeId = validated.id.replace(/[^\p{Script=Han}a-zA-Z0-9_-]/gu, "_");
    await writeJsonAtomic(path.join(this.continentsDir, `${safeId}.json`), validated);
  }

  async deleteContinent(id: string): Promise<void> {
    const safeId = id.replace(/[^\p{Script=Han}a-zA-Z0-9_-]/gu, "_");
    await fs.rm(path.join(this.continentsDir, `${safeId}.json`), { force: true }).catch(() => {});
  }

  async loadAllContinents(): Promise<Continent[]> {
    const entries = await fs.readdir(this.continentsDir, { withFileTypes: true }).catch(() => []);
    const out: Continent[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const raw = await readJsonFile(path.join(this.continentsDir, entry.name));
      if (!raw) continue;
      const parsed = ContinentSchema.safeParse(raw);
      if (parsed.success) out.push(parsed.data);
    }
    return out.sort(
      (a, b) => Number(b.pinned) - Number(a.pinned) || b.updated_at.localeCompare(a.updated_at),
    );
  }

  async loadRawNodeExcerpts(
    refs: ContinentSourceRef[],
    maxCharsPerNode = 1100,
  ): Promise<
    Array<{
      hole_id: string;
      hole_title: string;
      node_id: string;
      node_title: string;
      question: string;
      excerpt: string;
    }>
  > {
    const byHole = new Map<string, ContinentSourceRef[]>();
    for (const ref of refs) {
      const list = byHole.get(ref.hole_id) ?? [];
      list.push(ref);
      byHole.set(ref.hole_id, list);
    }
    const out: Array<{
      hole_id: string;
      hole_title: string;
      node_id: string;
      node_title: string;
      question: string;
      excerpt: string;
    }> = [];
    for (const [holeId, holeRefs] of byHole.entries()) {
      const safeHole = holeId.replace(/[^a-zA-Z0-9_-]/g, "_");
      const raw = (await readJsonFile(
        path.join(this.documentsDir, safeHole, "hole.json"),
      )) as RawHoleDocument | null;
      if (!raw || !Array.isArray(raw.nodes)) continue;
      const nodeMap = new Map(raw.nodes.map((n) => [n.id, n]));
      for (const ref of holeRefs) {
        const node = nodeMap.get(ref.node_id);
        if (!node || !node.markdown) continue;
        const clean = node.markdown.replace(/\s+/g, " ").trim();
        const excerpt = clean.length > maxCharsPerNode ? `${clean.slice(0, maxCharsPerNode)}…` : clean;
        out.push({
          hole_id: holeId,
          hole_title: raw.title || ref.hole_title,
          node_id: node.id,
          node_title: node.title || ref.resolved_question,
          question: ref.resolved_question,
          excerpt,
        });
      }
    }
    return out;
  }

  async appendRecallLog(entry: Record<string, unknown>): Promise<void> {
    await fs.mkdir(this.atlasDir, { recursive: true });
    await fs.appendFile(
      path.join(this.atlasDir, "recall-logs.jsonl"),
      `${JSON.stringify({ timestamp: new Date().toISOString(), ...entry })}\n`,
      "utf8",
    );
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

  async loadModelConfig(): Promise<AtlasModelConfig> {
    const defaults = defaultAtlasModelConfig();
    const raw = await readJsonFile(path.join(this.atlasDir, "config.json"));
    if (!raw) return defaults;
    const parsed = AtlasModelConfigSchema.safeParse(raw);
    if (!parsed.success) return defaults;
    return {
      schema_version: defaults.schema_version,
      fast: {
        ...defaults.fast,
        ...parsed.data.fast,
      },
      strong: {
        ...defaults.strong,
        ...parsed.data.strong,
      },
    };
  }

  async saveModelConfig(config: AtlasModelConfig): Promise<void> {
    const validated = AtlasModelConfigSchema.parse(config);
    await writeJsonAtomic(path.join(this.atlasDir, "config.json"), validated);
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
