/** @protects local PDF, Word and PowerPoint drafts feed the paste composer and keep images outside saved artifacts. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { strToU8, unzipSync, zipSync } from "fflate";
import { chromium } from "playwright";
import { startDevServer } from "../../scripts/dev.mjs";
import { haikuImage } from "../integration/fixtures/haiku-rag.mjs";
import { routeProvider, seedConfiguredBridge } from "../support/provider-mock.mjs";

const image = Buffer.from(haikuImage, "base64");
const relNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const namespaces = `xmlns:r="${relNamespace}" xmlns:w="urn:w" xmlns:a="urn:a" xmlns:p="urn:p"`;
const rels = (...parts) => `<Relationships>${parts.map(([id, target]) => `<Relationship Id="${id}" Target="${target}"/>`).join("")}</Relationships>`;

function office(entries) {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, typeof value === "string" ? strToU8(value) : value]))));
}

function pdfFixture() {
  const content = "BT /F1 14 Tf 20 160 Td (PDF sample text) Tj ET\nq 60 0 0 60 20 70 cm /Im0 Do Q\nBT /F1 14 Tf 20 30 Td (Below the figure) Tj ET\n";
  const pixels = "ff0000".repeat(4) + ">";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>", "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 6 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}endstream`,
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`,
  ];
  let file = "%PDF-1.4\n";
  const offsets = objects.map((object, index) => {
    const offset = file.length;
    file += `${index + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = file.length;
  file += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) file += `${String(offset).padStart(10, "0")} 00000 n \n`;
  return Buffer.from(`${file}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
}

test("local files open editable drafts, export matching image paths and save without embedding the images", { timeout: 90_000 }, async () => {
  const imageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rh-local-import-"));
  const server = await startDevServer({ port: 0, imageRoot });
  const browser = await chromium.launch();
  const model = new Client({ name: "controlled-vision-model", version: "1" });
  try {
    const tool = fileURLToPath(new URL("../../src/node/bridge/agents/document-image-mcp.js", import.meta.url));
    await model.connect(new StdioClientTransport({ command: process.execPath, args: [tool, imageRoot] }));
    const context = await browser.newContext();
    await seedConfiguredBridge(context);
    const page = await context.newPage();
    const streams = [];
    await routeProvider(page, { streams, async onProviderCall({ input }) {
      assert.equal(input.kind, "ask");
      const source = input.article.markdown.match(/\]\((\/docs\/[^)]+)\)/)?.[1];
      assert.ok(source);
      const result = CallToolResultSchema.parse(await model.callTool({ name: "read_image", arguments: { path: source } }));
      assert.equal(result.isError, undefined);
      assert.deepEqual(result.content.find((item) => item.type === "image"), { type: "image", mimeType: "image/png", data: haikuImage });
      streams.push([`# Figure explanation\n\nLocal image tool saw the figure.\n\n![Referenced figure](${source})`]);
    } });
    await page.goto(server.url);
    const start = () => page.getByRole("button", { name: "New Rabbithole", exact: true }).filter({ visible: true }).last().click();
    const paste = () => page.getByRole("button", { name: /Paste text or Markdown/ }).click();
    await start();
    await paste();
    const editor = page.getByRole("textbox", { name: "Paste text or Markdown" });
    const pick = (name, buffer) => page.getByLabel("Local document file").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
    await editor.fill("Keep this initial draft.");
    await pick("broken.docx", Buffer.from("not a ZIP"));
    await page.getByText(/Unreadable Office archive/).waitFor();
    assert.equal(await editor.inputValue(), "Keep this initial draft.");
    await pick("lesson.pdf", pdfFixture());
    await page.getByRole("button", { name: "Append to draft" }).click();
    const pdfDraft = await editor.inputValue();
    assert.match(pdfDraft, /Keep this initial draft[\s\S]*PDF sample text[\s\S]*!\[Page 1 figure 1\][\s\S]*Below the figure/);

    await pick("slides.pptx", office({
      "ppt/presentation.xml": `<p:presentation ${namespaces}><p:sldIdLst><p:sldId id="256" r:id="on"/><p:sldId id="257" r:id="off"/></p:sldIdLst></p:presentation>`,
      "ppt/_rels/presentation.xml.rels": rels(["on", "slides/slide1.xml"], ["off", "slides/slide2.xml"]),
      "ppt/slides/_rels/slide1.xml.rels": rels(["rPic", "../media/figure.png"]),
      "ppt/slides/slide1.xml": `<p:sld ${namespaces}><p:cSld><p:spTree><p:sp><a:p><a:r><a:t>Visible slide text</a:t></a:r></a:p></p:sp><p:pic><a:blip r:embed="rPic"/></p:pic></p:spTree></p:cSld></p:sld>`,
      "ppt/slides/slide2.xml": `<p:sld ${namespaces} show="0"><p:cSld><p:spTree><p:sp><a:p><a:r><a:t>Hidden slide text</a:t></a:r></a:p></p:sp></p:spTree></p:cSld></p:sld>`,
      "ppt/media/figure.png": image,
    }));
    await page.getByRole("button", { name: "Replace draft" }).click();
    assert.match(await editor.inputValue(), /Visible slide text[\s\S]*!\[Slide 1\]/);
    assert.doesNotMatch(await editor.inputValue(), /Hidden slide text|Keep this initial draft/);
    await page.keyboard.press("Escape");
    await start();
    await paste();
    assert.equal(await editor.inputValue(), "");
    assert.equal(await page.getByRole("link", { name: /Download .* image/ }).count(), 0);

    await page.getByLabel("Folder", { exact: true }).selectOption({ label: "New folder…" });
    await page.getByLabel("Folder name", { exact: true }).fill("Local references");
    await pick("manual.docx", office({
      "word/document.xml": `<w:document ${namespaces}><w:body><w:p><w:r><w:t>Final Word text</w:t><w:footnoteReference w:id="2"/></w:r><w:del><w:r><w:delText>Deleted text</w:delText></w:r></w:del></w:p><w:p><w:drawing><a:blip r:embed="rPic"/></w:drawing></w:p><w:p><w:r><w:t>Figure 1. System components.</w:t></w:r><w:oMath/></w:p><w:tbl><w:tr><w:trPr><w:del/></w:trPr><w:tc><w:p><w:r><w:t>Deleted row</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Table cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
      "word/_rels/document.xml.rels": rels(["rPic", "media/figure.png"]),
      "word/footnotes.xml": `<w:footnotes ${namespaces}><w:footnote w:id="2"><w:p><w:r><w:t>Footnote text</w:t></w:r></w:p></w:footnote></w:footnotes>`,
      "word/media/figure.png": image,
    }));
    const link = page.getByRole("link", { name: /Download 1 image/ });
    await link.waitFor();
    const draft = await editor.inputValue();
    assert.match(draft, /Final Word text[\s\S]*!\[Word paragraph 2\][\s\S]*Figure 1[\s\S]*Table cell[\s\S]*Footnote text/);
    assert.doesNotMatch(draft, /Deleted (?:text|row)/);
    assert.match(await page.locator("#composer-import-detail").textContent(), /formulas/);
    const downloadEvent = page.waitForEvent("download");
    await link.click();
    const download = await downloadEvent;
    const archive = unzipSync(await fs.readFile(await download.path()));
    const source = draft.match(/\]\((\/docs\/[^)]+)\)/)[1];
    const relative = source.slice("/docs/".length);
    assert.deepEqual(Object.keys(archive), [relative]);
    assert.deepEqual(Buffer.from(archive[relative]), image);
    const installed = path.join(imageRoot, relative);
    await fs.mkdir(path.dirname(installed), { recursive: true });
    await fs.writeFile(installed, archive[relative]);
    await editor.fill(`${draft}\n\nEdited before Create.`);
    await editor.press("Control+Enter");
    await page.getByText("Edited before Create.", { exact: true }).first().waitFor();
    await page.waitForFunction((src) => [...document.images].some((img) => img.getAttribute("src") === src && img.naturalWidth > 0), source);
    const portable = await page.evaluate(() => window.__rabbitholeTest.exportPortable());
    assert.deepEqual(portable.assets, {});
    assert.equal(portable.hole.folderName, "Local references");
    assert.ok(portable.hole.nodes[0].markdown.includes(source));
    await assert.rejects(page.evaluate(() => window.__rabbitholeTest.exportSnapshot()), /Cannot export frozen HTML with local/);
    await page.getByRole("button", { name: "Expand document", exact: true }).first().click();
    const question = page.locator("#composer-text");
    await question.fill("What does the figure show?");
    await question.press("Control+Enter");
    await page.getByText("Local image tool saw the figure.", { exact: true }).first().waitFor({ state: "attached" });
    const citedFigure = page.getByAltText("Referenced figure").first();
    assert.equal(await citedFigure.getAttribute("src"), source);
    await fs.unlink(installed);
    await page.reload();
    await page.getByAltText(`Local image unavailable: ${source}`).first().waitFor();
    await fs.writeFile(installed, archive[relative]);
    await page.getByRole("button", { name: "Toggle rabbitholes" }).click();
    await page.getByRole("button", { name: "manual", exact: true }).hover();
    await page.getByRole("button", { name: "Delete manual" }).click();
    await page.waitForFunction(async () => (await window.__rabbitholeTest.listStoredHoles()).length === 0);
    await context.close();
    assert.deepEqual(await fs.readFile(installed), image);
  } finally {
    await model.close();
    await browser.close();
    await server.close();
    await fs.rm(imageRoot, { recursive: true, force: true });
  }
});
