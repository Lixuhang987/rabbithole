/** @protects PDF and Word drafts preserve text and figures, and save images through the bridge outside saved artifacts. */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import { strToU8, zipSync } from "fflate";
import { chromium } from "playwright";
import { startDevServer } from "../../scripts/dev.mjs";
import { createBridge } from "../../src/node/bridge/server.js";
import { haikuImage } from "../integration/fixtures/haiku-rag.mjs";
import { BRIDGE_URL, MOCK_TOKEN, corsHeaders, routeProvider, seedConfiguredBridge } from "../support/provider-mock.mjs";

const image = Buffer.from(haikuImage, "base64");
const relNamespace = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const namespaces = `xmlns:r="${relNamespace}" xmlns:w="urn:w" xmlns:a="urn:a"`;
const rels = (...parts) => `<Relationships>${parts.map(([id, target]) => `<Relationship Id="${id}" Target="${target}"/>`).join("")}</Relationships>`;

function office(entries) {
  return Buffer.from(zipSync(Object.fromEntries(Object.entries(entries).map(([name, value]) => [name, typeof value === "string" ? strToU8(value) : value]))));
}

function pdfFixture() {
  const content = "/P <</MCID 1>> BDC BT /F1 14 Tf 20 30 Td (Below the figure) Tj ET EMC\nq 60 0 0 60 20 70 cm /Im0 Do Q\n/P <</MCID 0>> BDC BT /F1 14 Tf 20 160 Td (PDF sample text) Tj ET EMC\n/P <</MCID 2>> BDC BT /F1 8 Tf 20 12 Td (Recurring notice /) Tj 73 0 Td (Team Alpha) Tj ET BT /F1 8 Tf 180 12 Td (1) Tj ET EMC\n";
  const scanned = "q 60 0 0 60 20 70 cm /Im0 Do Q\nq 40 0 0 40 130 20 cm /Im0 Do Q\n";
  const diagram = "BT /F1 14 Tf 20 160 Td (Diagram label) Tj ET\nBT /F1 8 Tf 45 145 Td (Recurring  notice / Team Alpha) Tj ET\nBT /F1 8 Tf 30 110 Td (Recurring notice / Team Alpha cited in prose) Tj ET\nBT /F1 8 Tf 30 80 Td (One page only) Tj ET\nBT /F1 8 Tf 30 50 Td (One page only) Tj ET\n/P <</MCID 0>> BDC BT /F1 8 Tf 45 35 Td (Module inside tagged figure) Tj ET EMC\n/Figure <</MCID 1>> BDC 20 20 100 100 re S EMC\n/Figure <</MCID 2>> BDC 130 20 40 40 re S EMC\n";
  const stream = (value) => `<< /Length ${value.length} >>\nstream\n${value}endstream`;
  const pageObject = (contents, tags = "") => `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Resources << /Font << /F1 4 0 R >> /XObject << /Im0 6 0 R >> >> /Contents ${contents} 0 R ${tags} >>`;
  const pixels = "ff0000".repeat(4) + ">";
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R /MarkInfo << /Marked true >> /StructTreeRoot 7 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 10 0 R 12 0 R 14 0 R] /Count 4 >>",
    pageObject(5, "/StructParents 0"),
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    stream(content),
    `<< /Type /XObject /Subtype /Image /Width 2 /Height 2 /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length ${pixels.length} >>\nstream\n${pixels}\nendstream`,
    "<< /Type /StructTreeRoot /K [8 0 R 9 0 R 17 0 R 18 0 R 20 0 R] /ParentTree 16 0 R >>",
    "<< /Type /StructElem /S /P /P 7 0 R /Pg 3 0 R /K 0 >>",
    "<< /Type /StructElem /S /P /P 7 0 R /Pg 3 0 R /K 1 >>",
    pageObject(11), stream(scanned),
    pageObject(13, "/StructParents 1"), stream(diagram),
    pageObject(15), stream(""),
    "<< /Nums [0 [8 0 R 9 0 R 17 0 R] 1 [19 0 R 18 0 R 20 0 R]] >>",
    "<< /Type /StructElem /S /P /P 7 0 R /Pg 3 0 R /K 2 >>",
    "<< /Type /StructElem /S /Figure /P 7 0 R /Pg 12 0 R /K [19 0 R 1] >>",
    "<< /Type /StructElem /S /P /P 18 0 R /Pg 12 0 R /K 0 >>",
    "<< /Type /StructElem /S /Figure /P 7 0 R /Pg 12 0 R /K 2 >>",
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

test("local files open editable drafts after automatically writing their images to disk", { timeout: 90_000 }, async () => {
  const imageRoot = await fs.mkdtemp(path.join(os.tmpdir(), "rh-local-import-"));
  const server = await startDevServer({ port: 0, imageRoot });
  const browser = await chromium.launch();
  const model = new Client({ name: "controlled-vision-model", version: "1" });
  const bridge = await createBridge({ port: 0, env: { HOME: imageRoot, PATH: "", RABBITHOLE_IMAGE_DIR: imageRoot } });
  try {
    await bridge.start();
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
    let imageSaveAvailable = false;
    await page.route(`${BRIDGE_URL}/bridge/document-images`, async (route) => {
      if (route.request().method() === "OPTIONS") return route.fallback();
      const headers = await route.request().allHeaders();
      assert.equal(headers.authorization, `Bearer ${MOCK_TOKEN}`);
      if (!imageSaveAvailable) return route.fulfill({ status: 503, headers: corsHeaders(), json: { error: { message: "Bridge is restarting." } } });
      const response = await route.fetch({ url: `${bridge.url}/bridge/document-images`,
        headers: { ...headers, host: new URL(bridge.url).host, authorization: `Bearer ${bridge.token}` } });
      return route.fulfill({ response });
    });
    await page.goto(server.url);
    const start = () => page.getByRole("button", { name: "New Rabbithole", exact: true }).filter({ visible: true }).last().click();
    const paste = () => page.getByRole("button", { name: /Paste text or Markdown/ }).click();
    await start();
    await paste();
    const editor = page.getByRole("textbox", { name: "Paste text or Markdown" });
    const waitForDraft = async (text) => {
      await Promise.race([
        editor.evaluate((element, expected) => new Promise((resolve) => {
          if (element instanceof HTMLTextAreaElement && element.value.includes(expected)) resolve(undefined);
          else element.addEventListener("input", () => resolve(undefined), { once: true });
        }), text),
        page.getByText(/^Import failed\./).waitFor(),
      ]);
      assert.doesNotMatch(await page.locator("#ingest-status").textContent(), /Import failed/);
    };
    const pick = (name, buffer) => page.getByLabel("Local document file").setInputFiles({ name, mimeType: "application/octet-stream", buffer });
    assert.equal(await page.getByLabel("Local document file").getAttribute("accept"), ".pdf,.docx");
    await editor.fill("Keep this initial draft.");
    await pick("broken.docx", Buffer.from("not a ZIP"));
    await page.getByText(/Unreadable Office archive/).waitFor();
    assert.equal(await editor.inputValue(), "Keep this initial draft.");
    await pick("lesson.pdf", pdfFixture());
    await page.getByRole("button", { name: "Append to draft" }).click();
    await page.getByText(/Import failed\. Bridge is restarting/).waitFor();
    assert.equal(await editor.inputValue(), "Keep this initial draft.");
    imageSaveAvailable = true;
    await pick("lesson.pdf", pdfFixture());
    await page.getByRole("button", { name: "Append to draft" }).click();
    await waitForDraft("PDF sample text");
    const pdfDraft = await editor.inputValue();
    assert.match(pdfDraft, /Keep this initial draft[\s\S]*PDF sample text[\s\S]*!\[Page 1 figure 1\][\s\S]*Below the figure/);
    assert.match(pdfDraft, /## Page 2\n\n!\[Page 2 illustration\][\s\S]*## Page 3\n\nDiagram label[\s\S]*Complex Figure，需要本图信息时直接读取Page illustration\n\n!\[Page 3 illustration\]/);
    assert.equal(pdfDraft.match(/Complex Figure/g)?.length, 1);
    assert.doesNotMatch(pdfDraft, /Module inside tagged figure/);
    assert.doesNotMatch(pdfDraft, /Page 2 figure|## Page 4/);
    assert.equal(pdfDraft.match(/Recurring\s+notice/g)?.length, 1);
    assert.match(pdfDraft, /Recurring notice \/ Team Alpha cited in prose/);
    assert.equal(pdfDraft.match(/One page only/g)?.length, 2);
    assert.match(pdfDraft, /Below the figure[\s\S]*\b1\n\n## Page 2/);
    assert.match(await page.locator("#composer-import-detail").textContent(), /Page 2: no selectable text[\s\S]*OCR is not available/);
    assert.match(await page.locator("#composer-import-detail").textContent(), /Removed 2 repeated text lines/);

    await pick("slides.pptx", office({}));
    await page.getByText(/Export the PowerPoint presentation as a PDF/).waitFor();
    assert.equal(await editor.inputValue(), pdfDraft);
    await pick("slides-export.pdf", pdfFixture());
    await page.getByRole("button", { name: "Replace draft" }).click();
    await waitForDraft("# slides-export");
    assert.doesNotMatch(await editor.inputValue(), /# lesson|Keep this initial draft/);
    await page.keyboard.press("Escape");
    await start();
    await paste();
    assert.equal(await editor.inputValue(), "");

    await page.getByLabel("Folder", { exact: true }).selectOption({ label: "New folder…" });
    await page.getByRole("textbox", { name: "Folder name", exact: true }).fill("Local references");
    await pick("manual.docx", office({
      "[Content_Types].xml": '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="bin" ContentType="image/png"/></Types>',
      "_rels/.rels": `<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rMain" Type="${relNamespace}/officeDocument" Target="/word/document2.xml"/></Relationships>`,
      "word/document2.xml": `<w:document ${namespaces}><w:body><w:p><w:r><w:t>Final Word text</w:t><w:footnoteReference w:id="2"/></w:r><w:del><w:r><w:delText>Deleted text</w:delText></w:r></w:del></w:p><w:p><w:drawing><a:blip r:embed="rPic"/></w:drawing></w:p><w:p><w:r><w:t>Figure 1. System components.</w:t></w:r><w:oMath/></w:p><w:tbl><w:tr><w:trPr><w:del/></w:trPr><w:tc><w:p><w:r><w:t>Deleted row</w:t></w:r></w:p></w:tc></w:tr><w:tr><w:tc><w:p><w:r><w:t>Table cell</w:t></w:r></w:p></w:tc></w:tr></w:tbl></w:body></w:document>`,
      "word/_rels/document2.xml.rels": rels(["rPic", "../media/figure.bin"]),
      "word/footnotes.xml": `<w:footnotes ${namespaces}><w:footnote w:id="2"><w:p><w:r><w:t>Footnote text</w:t></w:r></w:p></w:footnote></w:footnotes>`,
      "media/figure.bin": image,
    }));
    await waitForDraft("Final Word text");
    const draft = await editor.inputValue();
    assert.match(draft, /Final Word text[\s\S]*!\[Word paragraph 2\][\s\S]*Figure 1[\s\S]*Table cell[\s\S]*Footnote text/);
    assert.doesNotMatch(draft, /Deleted (?:text|row)/);
    assert.match(await page.locator("#composer-import-detail").textContent(), /formulas/);
    const source = draft.match(/\]\((\/docs\/[^)]+)\)/)[1];
    const relative = source.slice("/docs/".length);
    const installed = path.join(imageRoot, relative);
    assert.deepEqual(await fs.readFile(installed), image);
    await editor.fill(`${draft}\n\nEdited before Create.`);
    await editor.press("Control+Enter");
    await page.getByText("Edited before Create.", { exact: true }).first().waitFor();
    await page.waitForFunction((src) => [...document.images].some((img) => img.getAttribute("src") === src && img.naturalWidth > 0), source);
    const portable = await page.evaluate(() => window.__rabbitholeTest.exportPortable());
    assert.deepEqual(portable.assets, {});
    assert.ok((await page.evaluate(() => window.__rabbitholeTest.readStoredHole())).folderId);
    assert.equal(portable.hole.folderId, undefined);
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
    await fs.writeFile(installed, image);
    await page.getByRole("button", { name: "Toggle rabbitholes" }).click();
    await page.getByRole("button", { name: "manual", exact: true }).hover();
    await page.getByRole("button", { name: "Delete manual" }).click();
    await page.waitForFunction(async () => (await window.__rabbitholeTest.listStoredHoles()).length === 0);
    await context.close();
    assert.deepEqual(await fs.readFile(installed), image);
  } finally {
    await model.close();
    await browser.close();
    await bridge.close();
    await server.close();
    await fs.rm(imageRoot, { recursive: true, force: true });
  }
});
