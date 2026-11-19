import { marked } from "marked";
import { withoutLocalConversations } from "./conversation.js";
import { getAssetContentType } from "./assets.js";
import { isDocumentImageHref } from "./document-image-path.js";
import { createPortableProjection, withoutGenerationDiagnostics } from "./portable-projection.js";

/** @typedef {import("./contracts/artifact.js").PersistedHole} PersistedHole */
/** @typedef {import("./contracts/artifact.js").PortableArtifact} PortableArtifact */

/**
 * @param {any} hole
 * @param {PersistedHole["view_state"]} viewState
 * @param {any} assets
 * @returns {PortableArtifact}
 */
export function createSnapshotProjection(hole, viewState, assets) {
  const projection = createPortableProjection({ ...hole, view_state: viewState }, assets);
  for (const node of projection.hole.nodes) {
    if (!node.markdown?.includes("![")) continue;
    marked.walkTokens(marked.lexer(node.markdown), (token) => {
      if (token.type === "image" && isDocumentImageHref(token.href)) {
        throw new Error("Cannot export frozen HTML with local /docs/ images. Remove those references or use managed images first.");
      }
    });
  }
  // Shares exclude personal extension state. A note's docked flag and a card's canvas pin are how
  // the page is shaped, so a snapshot keeps those while clearing personal state.
  projection.hole = {
    ...projection.hole,
    nodes: projection.hole.nodes.map((node) => ({
      ...node,
      extensions: {
        ...(node.extensions?.note ? { note: node.extensions.note } : {}),
        ...(node.extensions?.canvas ? { canvas: node.extensions.canvas } : {}),
      },
    })),
  };
  return projection;
}

/** @param {PortableArtifact} projection */
export function snapshotProjectionToFrozenHydration(projection) {
  const hole = withoutGenerationDiagnostics(withoutLocalConversations(projection.hole));
  /** @type {Record<string, string>} */
  const assetData = {};
  for (const [name, encoded] of Object.entries(projection.assets)) {
    assetData[name] = `data:${getAssetContentType(name)};base64,${encoded}`;
  }
  return {
    title: hole.title,
    root_id: hole.root_id,
    last_event_id: 0,
    view_state: hole.view_state,
    frozen: true,
    asset_data: assetData,
    nodes: hole.nodes,
  };
}
