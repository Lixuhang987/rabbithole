import { AnnotationMode, getDocument, GlobalWorkerOptions, OPS, Util } from "pdfjs-dist";

const PDF_ASSETS = "/document-parser/";
GlobalWorkerOptions.workerSrc = `${PDF_ASSETS}pdf.worker.min.mjs`;
const COMPOSITE_GRAPHICS = new Set([
  OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup, OPS.beginGroup,
  OPS.paintImageMaskXObject, OPS.paintImageMaskXObjectGroup, OPS.paintImageMaskXObjectRepeat, OPS.shadingFill,
  OPS.stroke, OPS.closeStroke, OPS.fill, OPS.eoFill, OPS.fillStroke, OPS.eoFillStroke, OPS.closeFillStroke, OPS.closeEOFillStroke,
]);
const IDENTITY = [1, 0, 0, 1, 0, 0];

function pageParagraphs(items, viewport, escapeText) {
  const paragraphs = [];
  let text = "";
  let top = 0;
  let previous;
  const flush = () => {
    if (text.trim()) paragraphs.push({ markdown: escapeText(text), top });
    text = "";
  };
  for (const item of items) {
    if (!("str" in item)) continue;
    const verticalGap = previous && Math.abs(item.transform[5] - previous.transform[5]);
    if (verticalGap > Math.max(item.height, previous?.height || 0, 2) * 1.65) flush();
    if (!text.trim()) top = viewport.convertToViewportPoint(item.transform[4], item.transform[5])[1];
    if (text && item.str && !/\s$/.test(text)) {
      const gap = previous && item.transform[4] - previous.transform[4] - previous.width;
      if (previous?.hasEOL || verticalGap > 2 || gap > Math.max(1, item.height * 0.12)) text += " ";
    }
    text += item.str;
    previous = item;
  }
  flush();
  return paragraphs;
}

function figureRegions({ fnArray, argsArray }, viewport) {
  if (fnArray.some((op) => COMPOSITE_GRAPHICS.has(op))) {
    return [{ left: 0, top: 0, right: Math.ceil(viewport.width), bottom: Math.ceil(viewport.height), fullPage: true }];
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
      const label = region.fullPage ? `${location} illustration` : `${location} figure ${index + 1}`;
      figures.push({ markdown: output.image(new Uint8Array(await blob.arrayBuffer()), "png", label), top: region.fullPage ? Infinity : region.top });
    }
    if (regions[0]?.fullPage) output.warn(`${location}: complex graphics were preserved as a page image.`);
    return figures;
  } finally {
    canvas.width = canvas.height = 0;
    crop.width = crop.height = 0;
  }
}

export async function parsePdfDocument(data, output, signal) {
  const loading = getDocument({ data, cMapUrl: `${PDF_ASSETS}cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${PDF_ASSETS}standard_fonts/`, isEvalSupported: false, enableXfa: false, stopAtErrors: true, maxImageSize: 32 * 1024 * 1024 });
  const abort = () => { void loading.destroy().catch(() => {}); };
  signal.addEventListener("abort", abort, { once: true });
  try {
    const pdf = await loading.promise;
    if (pdf.numPages > 250) throw new RangeError("The PDF exceeds the 250-page import limit.");
    const pages = [];
    for (let number = 1; number <= pdf.numPages; number += 1) {
      signal.throwIfAborted();
      const location = `Page ${number}`;
      let page;
      try { page = await pdf.getPage(number); }
      catch { output.warn(`${location}: could not read this page.`); continue; }
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: Math.min(2, 1800 / Math.max(base.width, base.height)) });
      let paragraphs = [];
      try {
        paragraphs = pageParagraphs((await page.getTextContent()).items, viewport, output.escapeText);
        if (!paragraphs.length) output.warn(`${location}: no selectable text. OCR is not available.`);
      } catch { output.warn(`${location}: text extraction failed.`); }
      try {
        const operators = await page.getOperatorList({ annotationMode: AnnotationMode.DISABLE });
        const regions = figureRegions(operators, viewport);
        if (regions.length) {
          for (const figure of await renderFigures(page, viewport, regions, location, output, signal)) {
            const following = paragraphs.findIndex(({ top }) => top > figure.top);
            paragraphs.splice(following < 0 ? paragraphs.length : following, 0, figure);
          }
        }
      } catch (error) {
        if (error instanceof RangeError) throw error;
        if (/image exceeded maximum allowed size/i.test(error.message)) throw new RangeError(`${location}: an embedded image exceeds the PDF pixel limit.`);
        output.warn(`${location}: some graphics could not be imported.`);
      } finally { page.cleanup(); }
      if (paragraphs.length) pages.push([`## ${location}`, ...paragraphs.map(({ markdown }) => markdown)].join("\n\n"));
    }
    signal.throwIfAborted();
    return pages.join("\n\n");
  } finally {
    signal.removeEventListener("abort", abort);
    await loading.destroy();
  }
}
