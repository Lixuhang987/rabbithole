import type { PersistedHole, SchemaVersion } from "./artifact.js";

/**
 * Storage port implemented by the bridge's `FsStore` and browser's `HttpStore`.
 *
 * Runtime authority: {@link ../store.js} (`RABBITHOLE_STORE_METHODS` and
 * `assertRabbitholeStore`). The assertion checks capabilities by method
 * presence; argument and result validation remains each implementation's job.
 */

export interface HoleSummary {
  hole_id: string;
  title: string;
  folderId: string | null;
  updated_at: string | null;
  node_count: number;
}

export interface FolderDetails {
  folderId: string;
  name: string;
  directory: string;
  instructions: string;
}

export type FolderSummary = Pick<FolderDetails, "folderId" | "name">;
export type FolderInput = Pick<FolderDetails, "name"> & Partial<Pick<FolderDetails, "instructions">>;

export type AssetBytes = Blob | ArrayBuffer | Uint8Array;

/** Structural Node.js `Buffer` view without requiring Node ambient types. */
export interface Buffer extends Uint8Array {}

export interface SaveHoleOptions {
  updatedAt?: string;
}

/** In-memory document accepted for canonicalization by both store backends. */
export type HoleForPersistence = Omit<PersistedHole, "schema_version" | "updated_at"> & {
  schema_version?: SchemaVersion;
  updated_at?: string | null;
};

export interface StagingHandle {
  ingest_id: string;
}

export interface RabbitholeStore {
  listHoles(): Promise<HoleSummary[]>;
  loadHole(holeId: string): Promise<PersistedHole | null>;
  saveHole(hole: HoleForPersistence, options?: SaveHoleOptions): Promise<void>;
  moveHoleToFolder?(holeId: string, folderId: string | null): Promise<PersistedHole>;
  deleteHole(holeId: string): Promise<void>;
  listAssets(holeId: string): Promise<string[]>;
  /**
   * Implementations expose their native binary type: `FsStore` returns a Node
   * `Buffer`, while `HttpStore` returns a browser `Blob`. Portable projection
   * normalizes either representation at its boundary.
   */
  getAsset(holeId: string, name: string): Promise<Buffer | Blob | null>;
  putAsset(holeId: string, name: string, bytes: AssetBytes): Promise<void>;
  deleteAsset(holeId: string, name: string): Promise<void>;
  createStaging(): Promise<StagingHandle>;
  putStagedAsset(ingestId: string, name: string, bytes: AssetBytes): Promise<void>;
  adoptStagedAssets(holeId: string, ingestId: string): Promise<string[]>;
  discardStaging(ingestId: string): Promise<void>;
  getAssets?(holeId: string): Promise<Array<{ name: string; blob: Buffer | Blob | null }>>;
  putAssets?(holeId: string, assets: Array<{ name: string; blob?: AssetBytes; bytes?: AssetBytes }>): Promise<void>;
}
