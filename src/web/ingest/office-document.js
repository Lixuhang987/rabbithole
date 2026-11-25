import { unzipSync } from "fflate";
import { hasLocalImageSignature, localImageMimeType } from "../../core/document-image-path.js";

const MAX_EXPANDED_BYTES = 64 * 1024 * 1024;
const CONTENT_TYPES = "[Content_Types].xml";
const OFFICE_DOCUMENT_TYPES = new Set([
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument",
  "http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument",
]);
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp"]);
const WORD_LIMITATIONS = new Set(["oMath", "oMathPara", "chart", "object", "pict", "txbxContent", "altChunk"]);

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

function resolvePartName(target, source = "") {
  if (!target) return undefined;
  try {
    const resolved = new URL(target, `https://office.invalid/${source}`);
    if (resolved.origin === "https://office.invalid" && !resolved.search && !resolved.hash) {
      return decodeURIComponent(resolved.pathname.slice(1));
    }
  } catch { return undefined; }
}

function readOfficePackage(bytes) {
  let expanded = 0;
  const names = new Set();
  function readParts(include) {
    let entries = 0;
    try {
      return unzipSync(bytes, { filter({ name, originalSize, size }) {
        if (++entries > 4000) throw new RangeError("Office archive exceeds the 4,000-entry limit.");
        if (!include(name)) return false;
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
  }
  const files = readParts((name) => name === CONTENT_TYPES);
  const xml = (name) => {
    if (!Object.hasOwn(files, name)) throw new Error(`Missing Office part: ${name}.`);
    const content = new TextDecoder().decode(files[name]);
    if (/<!DOCTYPE|<!ENTITY/i.test(content)) throw new Error("Office XML contains unsupported declarations.");
    const doc = new DOMParser().parseFromString(content, "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error(`Invalid Office XML: ${name}.`);
    return doc.documentElement;
  };
  const overrides = new Map();
  const defaults = new Map();
  if (Object.hasOwn(files, CONTENT_TYPES)) {
    const manifest = xml(CONTENT_TYPES);
    for (const part of children(manifest, "Override")) {
      overrides.set(resolvePartName(attr(part, "PartName")), attr(part, "ContentType"));
    }
    for (const part of children(manifest, "Default")) {
      defaults.set(attr(part, "Extension")?.toLowerCase(), attr(part, "ContentType"));
    }
  }
  const imageType = (name) => {
    const extension = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase();
    const mime = overrides.get(name) ?? defaults.get(extension) ?? localImageMimeType(name);
    return IMAGE_TYPES.has(mime) ? mime : undefined;
  };
  Object.assign(files, readParts((name) => name !== CONTENT_TYPES && (/\.(xml|rels)$/i.test(name) || imageType(name))));

  function* readRelationships(name) {
    const parts = name.split("/");
    const relsPath = [...parts.slice(0, -1), "_rels", `${parts.at(-1)}.rels`].join("/");
    if (!Object.hasOwn(files, relsPath)) return;
    for (const relationship of children(xml(relsPath), "Relationship")) {
      if (attr(relationship, "TargetMode") === "External") continue;
      const path = resolvePartName(attr(relationship, "Target"), name);
      if (path) yield { id: attr(relationship, "Id"), type: attr(relationship, "Type"), path };
    }
  }
  const relationships = (name) => new Map(Array.from(readRelationships(name), ({ id, path }) => [id, path]));
  const mainDocument = () => [...readRelationships("")].find(({ type }) => OFFICE_DOCUMENT_TYPES.has(type))?.path;
  return { files, xml, relationships, mainDocument, imageType };
}

function addPicture(element, relations, pkg, output, location) {
  const imageRef = attr(element, "embed");
  const name = relations.get(imageRef);
  const mimeType = name && pkg.imageType(name);
  const data = mimeType && Object.hasOwn(pkg.files, name) ? pkg.files[name] : null;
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

export function parseWordDocument(bytes, output) {
  const pkg = readOfficePackage(bytes);
  const path = pkg.mainDocument() ?? "word/document.xml";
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
          parts.push(addPicture(image, relations, pkg, output, label ? `${label} (${location})` : location));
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
