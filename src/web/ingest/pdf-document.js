import { AnnotationMode, getDocument, GlobalWorkerOptions, OPS, Util } from "pdfjs-dist";

const PDF_ASSETS = "/document-parser/";
GlobalWorkerOptions.workerSrc = `${PDF_ASSETS}pdf.worker.min.mjs`;
const COMPOSITE_GRAPHICS = new Set([
  OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup, OPS.beginGroup,
  OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat, OPS.shadingFill,
  OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
]);
const IDENTITY = [1, 0, 0, 1, 0, 0];
const COMPLEX_FIGURE_PLACEHOLDER = "Complex Figure，需要本图信息时直接读取Page illustration";

async function pageTextItems(page) {
  const { items } = await page.getTextContent({ includeMarkedContent: true });
  const groups = new Map();
  const scopes = [];
  let hasUntaggedText = false;
  for (const item of items) {
    if (item.type === "beginMarkedContent" || item.type === "beginMarkedContentProps") {
      scopes.push(item.id ?? scopes.at(-1));
    } else if (item.type === "endMarkedContent") {
      scopes.pop();
    } else if ("str" in item) {
      const id = scopes.at(-1);
      if (!id) {
        hasUntaggedText ||= Boolean(item.str.trim());
        continue;
      }
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(item);
    }
  }
  const tree = await page.getStructTree().catch(() => null);
  const ordered = [];
  const figureItems = new Set();
  let hasFigure = false;
  const stack = tree ? [{ node: tree, inFigure: false }] : [];
  while (stack.length) {
    const { node, inFigure } = stack.pop();
    const isFigure = node.role === "Figure";
    hasFigure ||= isFigure;
    const insideFigure = inFigure || isFigure;
    if (node.type === "content" && groups.has(node.id)) {
      for (const item of groups.get(node.id)) {
        ordered.push(item);
        if (insideFigure) figureItems.add(item);
      }
      groups.delete(node.id);
    }
    for (let index = (node.children?.length ?? 0) - 1; index >= 0; index -= 1) {
      stack.push({ node: node.children[index], inFigure: insideFigure });
    }
  }
  return { items: !tree || hasUntaggedText || groups.size ? items : ordered, figureItems, hasFigure };
}

function pageParagraphs(items, viewport, figureItems = undefined) {
  const paragraphs = [];
  let lines = [];
  let line = "";
  let top = 0;
  let previous;
  const flushLine = () => {
    const text = line.trim();
    if (text) lines.push({ text, key: text.replace(/\s+/g, " "), top });
    line = "";
  };
  const flushParagraph = () => {
    flushLine();
    if (lines.length) paragraphs.push(lines);
    lines = [];
  };
  for (const item of items) {
    if (!("str" in item)) continue;
    if (figureItems?.has(item)) {
      flushParagraph();
      previous = undefined;
      continue;
    }
    if (!item.str.trim()) {
      if (item.hasEOL) flushLine();
      else if (line) line += item.str;
      continue;
    }
    const height = Math.max(item.height, previous?.height || 0, 2);
    const verticalGap = previous && Math.abs(item.transform[5] - previous.transform[5]);
    const gap = previous && item.transform[4] - previous.transform[4] - previous.width;
    const horizontalGap = previous && Math.max(gap, previous.transform[4] - item.transform[4] - item.width);
    if (verticalGap > height * 1.65) flushParagraph();
    else if (previous?.hasEOL || verticalGap > Math.max(2, height * 0.3) || horizontalGap > Math.max(18, height * 3)) flushLine();
    if (!line) top = viewport.convertToViewportPoint(item.transform[4], item.transform[5])[1];
    else if (!/\s$/.test(line) && (verticalGap > 2 || gap > Math.max(1, item.height * 0.12))) line += " ";
    line += item.str;
    previous = item;
  }
  flushParagraph();
  return paragraphs;
}

function pdfMarkdown(pages, pageCount, output) {
  const requiredPages = Math.max(2, Math.ceil(pageCount / 2));
  const counts = new Map();
  for (const { paragraphs } of pages) {
    const keys = new Set();
    for (const lines of paragraphs) for (const { key } of lines) keys.add(key);
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  let removed = 0;
  const sections = [];
  for (const { location, paragraphs, figures } of pages) {
    const blocks = [];
    for (const lines of paragraphs) {
      const kept = lines.filter(({ key }) => counts.get(key) < requiredPages);
      removed += lines.length - kept.length;
      if (kept.length) blocks.push({ markdown: output.escapeText(kept.map(({ text }) => text).join(" ")), top: kept[0].top });
    }
    const visualOrder = blocks.every(({ top }, index) => !index || top >= blocks[index - 1].top);
    for (const figure of figures) {
      const following = visualOrder ? blocks.findIndex(({ top }) => top > figure.top) : -1;
      blocks.splice(following < 0 ? blocks.length : following, 0, figure);
    }
    if (blocks.length) sections.push([`## ${location}`, ...blocks.map(({ markdown }) => markdown)].join("\n\n"));
  }
  if (removed) output.warn(`Removed ${removed} repeated text lines. Each appeared on at least half of the PDF pages.`);
  return sections.join("\n\n");
}

function fullPageRegion(viewport) {
  return { left: 0, top: 0, right: Math.ceil(viewport.width), bottom: Math.ceil(viewport.height), fullPage: true };
}

function figureRegions({ fnArray, argsArray }, viewport) {
  if (fnArray.some((op) => COMPOSITE_GRAPHICS.has(op))) {
    return [fullPageRegion(viewport)];
  }
  const regions = [];
  const stack = [];
  let matrix = IDENTITY;
  for (const [index, op] of fnArray.entries()) {
    if (op === OPS.save || op === OPS.paintFormXObjectBegin) stack.push(matrix);
    if (op === OPS.restore || op === OPS.paintFormXObjectEnd) matrix = stack.pop() || IDENTITY;
    const transform = op === OPS.transform ? argsArray[index] : op === OPS.paintFormXObjectBegin ? argsArray[index]?.[0] : null;
    if (transform) matrix = Util.transform(matrix, transform);
    if (op !== OPS.paintImageXObject && op !== OPS.paintInlineImageXObject) continue;
    const [xMin, yMin, xMax, yMax] = Util.getAxialAlignedBoundingBox([0, 0, 1, 1], Util.transform(viewport.transform, matrix));
    const left = Math.max(0, Math.floor(xMin));
    const top = Math.max(0, Math.floor(yMin));
    const right = Math.min(Math.ceil(viewport.width), Math.ceil(xMax));
    const bottom = Math.min(Math.ceil(viewport.height), Math.ceil(yMax));
    if (right > left && bottom > top) regions.push({ left, top, right, bottom, fullPage: false });
  }
  return regions.sort((first, second) => first.top - second.top || first.left - second.left);
}

async function renderFigures(page, viewport, regions, location, output, signal) {
  const canvas = document.createElement("canvas");
  const crop = document.createElement("canvas");
  canvas.width = Math.max(1, Math.ceil(viewport.width));
  canvas.height = Math.max(1, Math.ceil(viewport.height));
  try {
    await page.render({ canvasContext: canvas.getContext("2d"), viewport, annotationMode: AnnotationMode.DISABLE }).promise;
    const figures = [];
    for (const [index, region] of regions.entries()) {
      signal.throwIfAborted();
      let bitmap = canvas;
      if (!region.fullPage) {
        const width = crop.width = region.right - region.left;
        const height = crop.height = region.bottom - region.top;
        crop.getContext("2d").drawImage(canvas, region.left, region.top, width, height, 0, 0, width, height);
        bitmap = crop;
      }
      const blob = await new Promise((resolve) => bitmap.toBlob(resolve, "image/png"));
      if (!(blob instanceof Blob)) throw new Error("PDF figure could not be rasterized.");
      const bytes = new Uint8Array(await blob.arrayBuffer());
      signal.throwIfAborted();
      const label = region.fullPage ? `${location} illustration` : `${location} figure ${index + 1}`;
      figures.push({ markdown: output.image(bytes, "png", label), top: region.fullPage ? Infinity : region.top });
    }
    return figures;
  } finally {
    canvas.width = canvas.height = 0;
    crop.width = crop.height = 0;
  }
}

export async function parsePdfDocument(data, output, { signal, onPage }) {
  signal.throwIfAborted();
  const loading = getDocument({ data, cMapUrl: `${PDF_ASSETS}cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${PDF_ASSETS}standard_fonts/`, isEvalSupported: false, enableXfa: false, stopAtErrors: true, maxImageSize: 32 * 1024 * 1024 });
  let disposal;
  const dispose = () => disposal ??= loading.destroy();
  const abort = () => { void dispose().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages > 250) throw new RangeError("The PDF exceeds the 250-page import limit.");
    const pages = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
      signal.throwIfAborted();
      onPage?.(number, pdf.numPages);
      const location = `Page ${number}`;
      let page;
      try { page = await pdf.getPage(number); }
      catch { output.warn(`${location}: could not read this page.`); continue; }
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2, 1800 / Math.max(base.width, base.height)) });
      let paragraphs = [];
      let figures = [];
      let text;
      let textFailed = false;
      try {
        text = await pageTextItems(page);
        paragraphs = pageParagraphs(text.items, viewport);
      } catch {
        signal.throwIfAborted();
        textFailed = true;
        output.warn(`${location}: text extraction failed.`);
      }
      try {
        const operators = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
        const imageOnly = !paragraphs.length;
        let regions = figureRegions(operators, viewport);
        if (text?.hasFigure || (imageOnly && (regions.length || operators.fnArray.some((op) => op === OPS.showText)))) {
          regions = [fullPageRegion(viewport)];
        }
        if (regions.length) {
          figures = await renderFigures(page, viewport, regions, location, output, signal);
          if (text?.hasFigure) {
            if (text.figureItems.size) paragraphs = pageParagraphs(text.items, viewport, text.figureItems);
            figures[0].markdown = `${COMPLEX_FIGURE_PLACEHOLDER}\n\n${figures[0].markdown}`;
          }
          if (imageOnly && !textFailed) output.warn(`${location}: no selectable text; preserved as a page image. OCR is not available.`);
        } else if (imageOnly && !textFailed) {
          output.warn(`${location}: no readable text or graphics.`);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof RangeError) throw error;
        if (/image exceeded maximum allowed size/i.test(error.message)) throw new RangeError(`${location}: an embedded image exceeds the PDF pixel limit.`);
        output.warn(`${location}: some graphics could not be imported.`);
      } finally { page.cleanup(); }
      if (paragraphs.length || figures.length) pages.push({ location, paragraphs, figures });
    }
    signal.throwIfAborted();
    return pdfMarkdown(pages, pdf.numPages, output);
  } finally {
    signal.removeEventListener("abort", abort);
    await dispose();
  }
}
