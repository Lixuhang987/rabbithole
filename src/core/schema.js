import { normalizeBackendConversation } from "./conversation.js";
import { validateLegacyAskOrigin } from "./hole/ask.js";
import { normalizeViewState } from "./hole/bookmark.js";
import { projectNode } from "./hole/node.js";
import { isFolderId } from "./store.js";

/** @typedef {import("./contracts/artifact.js").PersistedHole} PersistedHole */
/** @typedef {import("./contracts/artifact.js").PersistedNode} PersistedNode */

export const ROOT_HOLE_SCHEMA_VERSION = 2;
export const CURRENT_SCHEMA_VERSION = 3;
export const NEWER_SCHEMA_MESSAGE = "This Rabbithole was saved by a newer version of Rabbithole — update to open it.";

/** @template T @param {T} value @returns {T} */
export function cloneJson(value) {
  return JSON.parse(JSON.stringify(value ?? null));
}

/** @param {any} hole @param {{ updatedAt?: string, cloneExtensions?: boolean }} [options] @returns {PersistedHole} */
export function toPersistedHole(hole, { updatedAt = new Date().toISOString(), cloneExtensions = true } = {}) {
  const nodes = Array.isArray(hole?.nodes) ? hole.nodes : [];
  /** @type {PersistedHole} */
  const persisted = {
    schema_version: hole?.folderId == null ? ROOT_HOLE_SCHEMA_VERSION : CURRENT_SCHEMA_VERSION,
    hole_id: String(hole?.hole_id ?? ""),
    title: String(hole?.title ?? ""),
    folderId: hole?.folderId ?? null,
    root_id: String(hole?.root_id ?? ""),
    created_at: hole?.created_at ?? null,
    updated_at: updatedAt,
    view_state: normalizeViewState(hole?.view_state),
    nodes: nodes.map((/** @type {any} */ node) => toPersistedNode(node, { cloneExtensions })),
  };
  validatePersistedHole(persisted);
  return persisted;
}

/** @param {Partial<PersistedNode> | null | undefined} node @param {{ cloneExtensions?: boolean }} [_options] @returns {PersistedNode} */
export function toPersistedNode(node, _options = {}) {
  return projectNode(/** @type {Record<string, any>} */ (node || {}), "persist");
}

/** @param {unknown} raw @param {{ clone?: boolean }} [options] */
export function parsePersistedHole(raw, { clone = true } = {}) {
  const hole = /** @type {Record<string, any>} */ (clone ? cloneJson(raw) : raw);
  if (!hole || typeof hole !== "object" || Array.isArray(hole)) {
    throw new Error("Persisted Rabbithole must be an object");
  }
  if (Number(hole.schema_version) > CURRENT_SCHEMA_VERSION) {
    throw new Error(NEWER_SCHEMA_MESSAGE);
  }
  validatePersistedHole(hole);
  return /** @type {PersistedHole} */ (hole);
}

/** @param {any} hole @returns {hole is PersistedHole} */
export function validatePersistedHole(hole) {
  if (!hole || typeof hole !== "object" || Array.isArray(hole)) throw new Error("Persisted Rabbithole must be an object");
  if (hole.schema_version !== ROOT_HOLE_SCHEMA_VERSION && hole.schema_version !== CURRENT_SCHEMA_VERSION) {
    throw new Error("Persisted Rabbithole must have a supported schema_version.");
  }
  if (typeof hole.hole_id !== "string" || !hole.hole_id) throw new Error("Persisted Rabbithole hole_id must be a non-empty string");
  if (typeof hole.title !== "string") throw new Error("Persisted Rabbithole title must be a string");
  if (hole.schema_version === CURRENT_SCHEMA_VERSION ? !isFolderId(hole.folderId) : hole.folderId != null) {
    throw new Error("Invalid folder id in persisted Rabbithole.");
  }
  if (typeof hole.root_id !== "string" || !hole.root_id) throw new Error("Persisted Rabbithole root_id must be a non-empty string");
  if (!Array.isArray(hole.nodes)) throw new Error("Persisted Rabbithole nodes must be an array");
  for (const node of hole.nodes) validatePersistedNode(node);
  return true;
}

/** @param {any} node @returns {node is PersistedNode} */
function validatePersistedNode(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) throw new Error("Persisted node must be an object");
  if (typeof node.id !== "string" || !node.id) throw new Error("Persisted node id must be a non-empty string");
  if (node.parent_id !== null && typeof node.parent_id !== "string") throw new Error(`Persisted node ${node.id} parent_id must be string or null`);
  if (typeof node.title !== "string") throw new Error(`Persisted node ${node.id} title must be a string`);
  if (typeof node.markdown !== "string") throw new Error(`Persisted node ${node.id} markdown must be a string`);
  if (node.base_url !== null && typeof node.base_url !== "string") throw new Error(`Persisted node ${node.id} base_url must be string or null`);
  if (node.base_url_source !== null && !["explicit", "frontmatter", "inherited"].includes(node.base_url_source)) {
    throw new Error(`Persisted node ${node.id} base_url_source is invalid`);
  }
  validateLegacyAskOrigin(node.origin, node.id);
  if (!node.position || typeof node.position !== "object" || Array.isArray(node.position)
    || !Number.isFinite(node.position.x) || !Number.isFinite(node.position.y)) {
    throw new Error(`Persisted node ${node.id} position must contain finite x and y numbers`);
  }
  if (node.size !== null && (!node.size || typeof node.size !== "object" || Array.isArray(node.size)
    || !Number.isFinite(node.size.w) || !Number.isFinite(node.size.h) || node.size.w <= 0 || node.size.h <= 0)) {
    throw new Error(`Persisted node ${node.id} size must contain positive finite w and h numbers or be null`);
  }
  if (!Number.isFinite(node.font_scale) || node.font_scale <= 0) throw new Error(`Persisted node ${node.id} font_scale must be a positive number`);
  if (typeof node.collapsed !== "boolean") throw new Error(`Persisted node ${node.id} collapsed must be a boolean`);
  if (node.status !== "pending" && node.status !== "answered") throw new Error(`Persisted node ${node.id} status is invalid`);
  if (typeof node.read !== "boolean") throw new Error(`Persisted node ${node.id} read must be a boolean`);
  if (node.created_at !== null && typeof node.created_at !== "string") throw new Error(`Persisted node ${node.id} created_at must be string or null`);
  if (!node.extensions || typeof node.extensions !== "object" || Array.isArray(node.extensions)) {
    throw new Error(`Persisted node ${node.id} extensions must be a JSON object`);
  }
  const generation = node.extensions.generation;
  if (generation != null && (typeof generation !== "object" || Array.isArray(generation)
    || !["running", "failed", "stopped"].includes(generation.state)
    || (generation.message != null && typeof generation.message !== "string")
    || (generation.code != null && typeof generation.code !== "string")
    || (generation.session !== undefined && !normalizeBackendConversation(generation.session)))) {
    throw new Error(`Persisted node ${node.id} generation state is invalid`);
  }
  return true;
}
