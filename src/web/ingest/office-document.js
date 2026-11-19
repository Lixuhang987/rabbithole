import { unzipSync } from "fflate";
import { hasLocalImageSignature, localImageMimeType } from "../../core/document-image-path.js";

const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const WORD_LIMITATIONS = new Set(["oMath", "oMathPara", "chart", "object", "pict", "txbxContent", "altChunk"]);
const SLIDE_LIMITATIONS = new Set(["oMath", "oMathPara", "chart", "oleObj", "videoFile", "audioFile", "relIds", "cxnSp", "contentPart"]);

function attr(element, name) {
  return [...element.attributes].find((attribute) => attribute.localName === name)?.value;
}

function children(element, name) {
  return [...(element?.children || [])].filter((child) => !name || child.localName === name);
}

function first(element, name) {
  return children(element, name)[0];
}

function descendants(element, name) {
  return [...element.getElementsByTagNameNS("*", name)];
}

function readOfficePackage(bytes, prefix) {
  let expanded = 0;
  let entries = 0;
  const names = new Set();
  let files;
  try {
    files = unzipSync(bytes, { filter({ name, originalSize, size }) {
      if (++entries > 4000) throw new RangeError("Office archive exceeds the 4,000-entry limit.");
      if (!name.startsWith(prefix) || (!/\.(xml|rels)$/i.test(name) && !localImageMimeType(name))) return false;
      if (names.has(name)) throw new Error("Duplicate Office archive entry.");
      names.add(name);
      expanded += Math.max(originalSize, size);
      if (expanded > MAX_EXPANDED_BYTES) throw new RangeError("Office archive exceeds the 64 MiB expanded size limit.");
      return true;
    } });
  } catch (error) {
    if (error instanceof RangeError) throw error;
    throw new Error("Unreadable Office archive. Check that the file is valid and not encrypted.");
  }
  const xml = (name) => {
    if (!Object.hasOwn(files, name)) throw new Error(`Missing Office part: ${name}.`);
    const content = new TextDecoder().decode(files[name]);
    if (/<!DOCTYPE|<!ENTITY/i.test(content)) throw new Error("Office XML contains unsupported declarations.");
    const doc = new DOMParser().parseFromString(content, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error(`Invalid Office XML: ${name}.`);
    return doc.documentElement;
  };
  const relationships = (name) => {
    const parts = name.split("/");
    const relsPath = [...parts.slice(0, -1), "_rels", `${parts.at(-1)}.rels`].join("/");
    const map = new Map();
    if (!Object.hasOwn(files, relsPath)) return map;
    for (const relationship of children(xml(relsPath), "Relationship")) {
      const target = attr(relationship, "Target");
      if (!target || attr(relationship, "TargetMode") === "External") continue;
      try {
        const resolved = new URL(target, `https://office.invalid/${name}`);
        if (resolved.origin === "https://office.invalid" && !resolved.search && !resolved.hash) {
          map.set(attr(relationship, "Id"), decodeURIComponent(resolved.pathname.slice(1)));
        }
      } catch { continue; }
    }
    return map;
  };
  return { files, xml, relationships };
}

function addPicture(element, relations, files, output, location) {
  const imageRef = attr(element, "embed");
  const name = relations.get(imageRef);
  const mimeType = name && localImageMimeType(name);
  const data = mimeType && Object.hasOwn(files, name) ? files[name] : null;
  if (!data?.length) {
    output.warn(`${location}: a linked, unsupported, or missing image was skipped.`);
    return "";
  }
  if (!hasLocalImageSignature(data, mimeType)) {
    output.warn(`${location}: an image with invalid data was skipped.`);
    return "";
  }
  return output.image(data, mimeType.split("/")[1], location);
}

function parseWord(pkg, output) {
  const path = "word/document.xml";
  const document = pkg.xml(path);
  const body = first(document, "body");
  if (!body) throw new Error("The Word file has no document body.");
  const refs = new Set();
  let paragraphNumber = 0;
  function paragraph(element, relations, location) {
    const parts = [];
    let text = "";
    const flush = () => {
      if (text.trim()) parts.push(output.escapeText(text));
      text = "";
    };
    function visit(item) {
      const tag = item.localName;
      if (["del", "moveFrom", "rPr", "pPr", "commentRangeStart", "commentRangeEnd", "commentReference"].includes(tag)) return;
      if (WORD_LIMITATIONS.has(tag)) {
        output.warn("Some Word formulas, charts, text boxes, or embedded objects could not be imported.");
        return;
      }
      if (tag === "AlternateContent") {
        const choice = first(item, "Choice") || first(item, "Fallback");
        if (choice) visit(choice);
        return;
      }
      if (tag === "t") text += item.textContent;
      else if (tag === "tab") text += " ";
      else if (tag === "br" || tag === "cr") text += "\n";
      else if (tag === "footnoteReference") {
        const id = attr(item, "id");
        refs.add(id);
        text += ` [Footnote ${id}]`;
      } else if (tag === "drawing") {
        const images = descendants(item, "blip");
        if (!images.length) output.warn("Some Word drawings could not be imported as bitmaps.");
        for (const image of images) {
          const label = descendants(item, "docPr")[0]?.getAttribute("descr");
          flush();
          parts.push(addPicture(image, relations, pkg.files, output, label ? `${label} (${location})` : location));
        }
      } else {
        for (const child of children(item)) visit(child);
      }
    }
    visit(element);
    flush();
    return parts.filter(Boolean).join("\n\n");
  }
  function blocks(element, relations, note = "") {
    return children(element).map((block) => {
      if (block.localName === "p") return paragraph(block, relations, note || `Word paragraph ${++paragraphNumber}`);
      if (block.localName === "tbl") {
        return children(block, "tr").filter((row) => !first(first(row, "trPr"), "del"))
          .map((row) => children(row, "tc").map((cell) => blocks(cell, relations, note) || "—").join("  |  ")).join("\n\n");
      }
      if (["sdt", "sdtContent", "customXml", "ins", "moveTo"].includes(block.localName)) return blocks(block, relations, note);
      if (WORD_LIMITATIONS.has(block.localName)) output.warn("Some embedded Word content was skipped.");
      return "";
    }).filter(Boolean).join("\n\n");
  }
  const sections = [blocks(body, pkg.relationships(path))];
  const notesPath = "word/footnotes.xml";
  if (refs.size) {
    try {
      const notes = new Map(children(pkg.xml(notesPath), "footnote").map((note) => [attr(note, "id"), note]));
      const relations = pkg.relationships(notesPath);
      for (const id of refs) {
        const label = `Footnote ${id}`;
        const note = notes.get(id);
        if (!note) output.warn(`${label} could not be found.`);
        else sections.push(`**${output.escapeText(label)}**\n\n${blocks(note, relations, label)}`);
      }
    } catch (error) {
      if (error instanceof RangeError) throw error;
      output.warn("Some Word footnotes could not be read.");
    }
  }
  return sections.filter(Boolean).join("\n\n");
}

function parseSlides(pkg, output) {
  const path = "ppt/presentation.xml";
  const order = children(first(pkg.xml(path), "sldIdLst"), "sldId");
  const index = pkg.relationships(path);
  if (order.length > 250) throw new RangeError("The presentation exceeds the 250-slide import limit.");
  return order.map((entry, position) => {
    const label = `Slide ${position + 1}`;
    try {
      const relationship = [...entry.attributes].find((attribute) => attribute.localName === "id" && attribute.namespaceURI?.endsWith("/relationships"));
      const name = index.get(relationship?.value);
      const slide = pkg.xml(name);
      if (["0", "false"].includes(slide.getAttribute("show"))) return "";
      const relations = pkg.relationships(name);
      const tree = first(first(slide, "cSld"), "spTree");
      const parts = [];
      function visit(shape) {
        const tag = shape.localName;
        if (SLIDE_LIMITATIONS.has(tag)) {
          output.warn(`${label}: some charts, formulas, media, or drawing objects were skipped.`);
          return;
        }
        if (tag === "p") {
          const runs = children(shape).map((run) => run.localName === "br" ? "\n" : first(run, "t")?.textContent || "");
          const text = output.escapeText(runs.join(""));
          if (text) parts.push(text);
          if (descendants(shape, "oMath").length) output.warn(`${label}: some formulas were skipped.`);
          return;
        }
        if (tag === "pic") {
          const alt = descendants(shape, "cNvPr")[0]?.getAttribute("descr");
          const images = descendants(shape, "blip");
          if (!images.length) output.warn(`${label}: a picture could not be extracted.`);
          for (const image of images) parts.push(addPicture(image, relations, pkg.files, output, alt ? `${alt} (${label})` : label));
          return;
        }
        if (tag === "sp" && (!descendants(shape, "t").length || descendants(shape, "custGeom").length)) {
          output.warn(`${label}: some vector shapes were not preserved.`);
        }
        for (const child of children(shape)) visit(child);
      }
      if (tree) visit(tree);
      const body = parts.filter(Boolean).join("\n\n");
      if (!body) output.warn(`${label}: no extractable text or images.`);
      return body ? `## ${label}\n\n${body}` : "";
    } catch (error) {
      if (error instanceof RangeError) throw error;
      output.warn(`${label}: could not read this slide.`);
      return "";
    }
  }).filter(Boolean).join("\n\n");
}

const officeFormats = { docx: { prefix: "word/", parse: parseWord }, pptx: { prefix: "ppt/", parse: parseSlides } };

export function parseOfficeDocument(bytes, format, output) {
  const { prefix, parse } = officeFormats[format];
  return parse(readOfficePackage(bytes, prefix), output);
}
