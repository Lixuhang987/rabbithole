import { buildSnapshotHtml } from '../../src/core/snapshot-html.js';
import { createSnapshotProjection } from '../../src/core/snapshot-projection.js';
import { toPersistedHole } from '../../src/core/schema.js';
import { getUiAssets, getDompurifyScript, getMermaidScript } from '../../src/node/shared/dist-assets.js';
export async function snapshotFixture(hole, assets = {}) {
  const ui = await getUiAssets();
  return buildSnapshotHtml({ title: hole.title, stylesheetText: ui.stylesheetText, frozenClientSource: ui.frozenClientSource,
    dompurifySource: getDompurifyScript(), mermaidSource: getMermaidScript(),
    snapshotProjection: createSnapshotProjection(toPersistedHole({ hole_id: 'snapshot-fixture', created_at: new Date().toISOString(), ...hole }), hole.view_state || null, assets) });
}

/** @returns {import("../../src/core/contracts/artifact.js").PortableArtifact} */
export function portableSample(markdown = '', assets = {}) {
  const created_at = '2026-01-01T00:00:00.000Z';
  return { format: 'rabbithole', format_version: 1, assets, hole: {
    hole_id: 'calm-rabbit-000001', title: 'Notebook', root_id: 'root', created_at, updated_at: created_at,
    view_state: null, nodes: [{
      id: 'root', parent_id: null, title: 'Reading', markdown, base_url: null, base_url_source: null,
      origin: null, position: { x: 0, y: 0 }, size: null, font_scale: 1, collapsed: false,
      status: 'answered', read: true, created_at, extensions: {},
    }],
  }};
}

/** @returns {import("../../src/core/contracts/artifact.js").PortableArtifact} */
export function assetSample() {
  return portableSample('![pixel](asset:pixel.png)\n\n![vector](asset:mark.svg)', {
    'pixel.png': 'iVBORw0KGgo=',
    'mark.svg': 'PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPjwvU3ZnPg==',
  });
}
