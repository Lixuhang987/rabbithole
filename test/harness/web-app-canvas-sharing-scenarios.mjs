import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { webkit } from "playwright";
import { extractSnapshotPayload } from "../../src/core/portable-import.js";
import { serializeForInlineScript } from "../../src/core/utils.js";
import { assertCodeCopy } from "../support/code-copy.mjs";
import { BRIDGE_URL, MOCK_MODEL, MOCK_TOKEN, corsHeaders, routeProvider, seedConfiguredBridge } from "../support/provider-mock.mjs";
import { ROOT, bootWebApp } from "../support/web-app-harness.mjs";
import { assertSelectionPopoverUsable, panCanvasBy, selectVisibleText } from "../support/visible-selection.mjs";

const PROVIDER_URL = `${BRIDGE_URL}/bridge/generate`;

const hostilePayloadValue = { text: "</script><>&\u2028\u2029" };
const hostilePayloadJson = serializeForInlineScript(hostilePayloadValue);
assert(!/[<>&\u2028\u2029]/u.test(hostilePayloadJson), "portable payload escaping must neutralize HTML delimiters and JavaScript line separators");
assert.deepEqual(JSON.parse(hostilePayloadJson), hostilePayloadValue, "escaped inert payload text must JSON.parse byte-exactly");

const app = await bootWebApp();
const { browser, baseUrl } = app;
const group = process.env.RABBITHOLE_E2E_GROUP || "all";
const mobileWebKit = group === "mobile" || group === "all" ? await webkit.launch() : null;
try {
  if (group === "mobile" || group === "all") {
    await verifyMobileCanvasNavigation(browser, "chromium");
    await verifyMobileCanvasNavigation(mobileWebKit, "webkit");
    await verifyDesktopReaderLayout(browser);
    await verifyMobileSelectionSurface(browser, "chromium");
    await verifyMobileSelectionSurface(mobileWebKit, "webkit");
  }
  if (group === "sharing" || group === "all") {
    await verifyCardMenu();
    await verifyCanvasBranching();
  }
  console.log(`web app ${group} verification passed`);
} finally {
  await mobileWebKit?.close();
  await app.close();
}

async function verifyMobileCanvasNavigation(browserEngine, engineName) {
  const context = await browserEngine.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  try {
    await seedConfiguredBridge(context);
    const page = await context.newPage();
    await routeProvider(page);
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    const paragraphs = Array.from({ length: 42 }, (_, index) =>
      `Paragraph ${index + 1}. Mobile canvas navigation must keep card reading independent from camera movement.`).join("\n\n");
    await createDocument(page, `# Mobile canvas navigation\n\n${paragraphs}`);
    await page.waitForFunction(() => {
      const body = document.querySelector(".card.root .card-body");
      return document.body.classList.contains("mode-canvas")
        && body && body.scrollHeight > body.clientHeight + 100
        && getComputedStyle(document.getElementById("world")).transform !== "none";
    });

    const toolbar = await page.locator("#taskbar").evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const controls = ["t-zout", "zoom-label", "t-zin"].map((id) => {
        const item = document.getElementById(id).getBoundingClientRect();
        return { id, width: item.width, height: item.height, right: item.right };
      });
      return { left: rect.left, right: rect.right, width: rect.width, viewportWidth: innerWidth,
        scrollable: element.scrollWidth > element.clientWidth, controls };
    });
    assert(toolbar.left >= 0 && toolbar.right <= toolbar.viewportWidth,
      `${engineName}: mobile taskbar must stay inside the viewport (${JSON.stringify(toolbar)})`);
    for (const control of toolbar.controls) {
      assert(control.width >= 44 && control.height >= 44,
        `${engineName}: ${control.id} must be a reliable mobile touch target (${JSON.stringify(control)})`);
    }
    // Start from a known scale: initial framing may still be settling on a
    // resource-constrained mobile engine, and zoom-in is intentionally a no-op
    // at the 250% ceiling.
    await page.click("#zoom-label");
    await page.waitForFunction(() => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(document.getElementById("world")).transform);
      return Math.abs(matrix.a - 1) < 0.001;
    });
    const scaleBeforeButton = await readCanvasView(page);
    await page.click("#t-zin");
    await page.waitForFunction((previousScale) => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(document.getElementById("world")).transform);
      return matrix.a > previousScale + 0.01;
    }, scaleBeforeButton.scale);
    const scaleAfterButton = await readCanvasView(page);
    assert(scaleAfterButton.scale > scaleBeforeButton.scale,
      `${engineName}: mobile zoom-in control must change the canvas scale`);
    await page.click("#zoom-label");
    await page.waitForFunction(() => {
      const matrix = new DOMMatrixReadOnly(getComputedStyle(document.getElementById("world")).transform);
      return Math.abs(matrix.a - 1) < 0.001;
    });
    const resetView = await readCanvasView(page);
    assert(Math.abs(resetView.scale - 1) < 0.001,
      `${engineName}: tapping the mobile zoom label must reset to 100%`);

    if (engineName === "chromium") await verifyRealChromiumTouches(context, page);

    const contentRoute = await page.locator(".card.root .card-body").evaluate((body) => {
      const world = document.getElementById("world");
      function view() {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(world).transform);
        return { x: matrix.e, y: matrix.f, scale: matrix.a };
      }
      function fire(type, id, x, y, buttons) {
        const event = new PointerEvent(type, { bubbles: true, cancelable: true,
          pointerId: id, pointerType: "touch", isPrimary: true, button: 0,
          buttons, clientX: x, clientY: y });
        body.dispatchEvent(event);
        return event.defaultPrevented;
      }
      const before = view();
      const downPrevented = fire("pointerdown", 11, 180, 420, 1);
      const movePrevented = fire("pointermove", 11, 180, 350, 1);
      fire("pointerup", 11, 180, 350, 0);
      return { before, after: view(), downPrevented, movePrevented,
        touchAction: getComputedStyle(body).touchAction,
        scrollable: body.scrollHeight > body.clientHeight };
    });
    assert.equal(contentRoute.downPrevented, false,
      `${engineName}: a one-finger card gesture must remain available to the native scroller`);
    assert.equal(contentRoute.movePrevented, false,
      `${engineName}: card scrolling must not be stolen by the canvas camera`);
    assert.equal(contentRoute.scrollable, true, `${engineName}: the mobile card fixture must actually scroll`);
    assert.match(contentRoute.touchAction, /pan-x|pan-y/,
      `${engineName}: card bodies must advertise native one-finger panning`);
    assert.deepEqual(contentRoute.after, contentRoute.before,
      `${engineName}: a one-finger gesture inside a card must not move the canvas`);

    const backgroundPan = await page.locator("#viewport").evaluate((surface) => {
      const world = document.getElementById("world");
      function view() {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(world).transform);
        return { x: matrix.e, y: matrix.f, scale: matrix.a };
      }
      function fire(type, x, y, buttons) {
        surface.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
          pointerId: 21, pointerType: "touch", isPrimary: true, button: 0,
          buttons, clientX: x, clientY: y }));
      }
      const before = view();
      fire("pointerdown", 340, 730, 1);
      fire("pointermove", 292, 668, 1);
      fire("pointerup", 292, 668, 0);
      return { before, after: view(), panning: surface.classList.contains("panning") };
    });
    assert(Math.abs((backgroundPan.after.x - backgroundPan.before.x) + 48) < 0.01,
      `${engineName}: one finger on empty canvas must pan horizontally 1:1 (${JSON.stringify(backgroundPan)})`);
    assert(Math.abs((backgroundPan.after.y - backgroundPan.before.y) + 62) < 0.01,
      `${engineName}: one finger on empty canvas must pan vertically 1:1 (${JSON.stringify(backgroundPan)})`);
    assert.equal(backgroundPan.after.scale, backgroundPan.before.scale,
      `${engineName}: one-finger canvas panning must not alter zoom`);
    assert.equal(backgroundPan.panning, false, `${engineName}: the pan state must clean up after pointerup`);

    const pinch = await page.locator(".card.root .card-body").evaluate((body) => {
      const surface = document.getElementById("viewport");
      const world = document.getElementById("world");
      function view() {
        const matrix = new DOMMatrixReadOnly(getComputedStyle(world).transform);
        return { x: matrix.e, y: matrix.f, scale: matrix.a };
      }
      function fire(type, id, x, y, buttons, primary) {
        body.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true,
          pointerId: id, pointerType: "touch", isPrimary: primary, button: 0,
          buttons, clientX: x, clientY: y }));
      }
      const before = view();
      const startMid = { x: 160, y: 340 };
      const anchor = { x: (startMid.x - before.x) / before.scale,
        y: (startMid.y - before.y) / before.scale };
      fire("pointerdown", 31, 80, 340, 1, true);
      fire("pointerdown", 32, 240, 340, 1, false);
      fire("pointermove", 31, 50, 320, 1, true);
      fire("pointermove", 32, 310, 380, 1, false);
      const after = view();
      const finalMid = { x: 180, y: 350 };
      const anchoredAt = { x: anchor.x * after.scale + after.x,
        y: anchor.y * after.scale + after.y };
      fire("pointerup", 31, 50, 320, 0, true);
      fire("pointerup", 32, 310, 380, 0, false);
      return { before, after, finalMid, anchoredAt,
        pinching: surface.classList.contains("pinching"),
        panning: surface.classList.contains("panning") };
    });
    assert(pinch.after.scale > pinch.before.scale * 1.5,
      `${engineName}: spreading two fingers must zoom the canvas continuously (${JSON.stringify(pinch)})`);
    assert(Math.abs(pinch.anchoredAt.x - pinch.finalMid.x) < 0.05
      && Math.abs(pinch.anchoredAt.y - pinch.finalMid.y) < 0.05,
      `${engineName}: pinch zoom must keep the original midpoint content under the moving fingers (${JSON.stringify(pinch)})`);
    assert.equal(pinch.pinching, false, `${engineName}: pinch state must clean up after both fingers lift`);
    assert.equal(pinch.panning, false, `${engineName}: pinch-to-pan continuation must clean up after the last finger lifts`);

    // Touch gestures arm the canvas ghost-click suppressor for up to 450ms —
    // let it lapse before driving the expand control.
    await page.waitForTimeout(600);
    await page.evaluate(() => document.querySelector(".card.current [aria-label='Expand document']").click());
    await page.waitForFunction(() => !document.body.classList.contains("mode-canvas"));
    await page.waitForFunction(() => !document.body.classList.contains("mode-flight"));
    assert.deepEqual(await composerRowState(page, "#composer-actions"), { lensesVisible: true, commitsHidden: true },
      `${engineName}: an empty mobile reader composer must rest on the three presets with the commit pair hidden`);
    await page.fill("#composer-text", "Mobile follow-up draft");
    const mobileReader = await page.evaluate(() => {
      const rect = (selector) => {
        const value = document.querySelector(selector).getBoundingClientRect();
        return { left: value.left, right: value.right, top: value.top, bottom: value.bottom,
          width: value.width, height: value.height };
      };
      const main = document.getElementById("reader-main");
      const input = document.getElementById("composer-text");
      const commits = Array.from(document.querySelectorAll("#composer-actions .ask-commit")).map((button) => {
        const value = button.getBoundingClientRect();
        return { left: value.left, right: value.right, top: value.top, bottom: value.bottom,
          width: value.width, height: value.height };
      });
      return {
        viewport: { width: innerWidth, height: innerHeight },
        reader: rect("#reader"),
        top: rect("#taskbar"),
        main: { ...rect("#reader-main"), clientWidth: main.clientWidth, scrollWidth: main.scrollWidth,
          clientHeight: main.clientHeight, scrollHeight: main.scrollHeight, touchAction: getComputedStyle(main).touchAction },
        column: rect(".reader-col"),
        composer: rect("#composer"),
        inputFont: parseFloat(getComputedStyle(input).fontSize),
        commits,
        notesDisplay: getComputedStyle(document.getElementById("margin-notes")).display,
      };
    });
    assert.equal(mobileReader.reader.width, mobileReader.viewport.width,
      `${engineName}: the mobile reader must own the full viewport width (${JSON.stringify(mobileReader)})`);
    assert(mobileReader.main.width >= mobileReader.viewport.width - 1,
      `${engineName}: the hidden desktop branch rail must not squeeze the document (${JSON.stringify(mobileReader)})`);
    assert(mobileReader.column.width >= mobileReader.viewport.width - 48,
      `${engineName}: the phone reading column must remain comfortably readable (${JSON.stringify(mobileReader)})`);
    assert(mobileReader.main.scrollWidth <= mobileReader.main.clientWidth,
      `${engineName}: the mobile reader must not have page-level horizontal overflow (${JSON.stringify(mobileReader)})`);
    assert(mobileReader.main.scrollHeight > mobileReader.main.clientHeight + 200,
      `${engineName}: the mobile reader fixture must expose a real vertical reading surface`);
    assert.match(mobileReader.main.touchAction, /pan-y/,
      `${engineName}: one-finger swipes must be routed to native vertical reading (${JSON.stringify(mobileReader)})`);
    assert(mobileReader.composer.bottom <= mobileReader.viewport.height + 0.5,
      `${engineName}: the follow-up composer must remain above the phone viewport edge (${JSON.stringify(mobileReader)})`);
    assert(mobileReader.inputFont >= 16,
      `${engineName}: the mobile follow-up field must not trigger iOS focus zoom`);
    assert(mobileReader.commits.every((target) => target.width >= 44 && target.height >= 44),
      `${engineName}: both mobile follow-up commit targets must be at least 44px (${JSON.stringify(mobileReader)})`);
    assert.equal(mobileReader.notesDisplay, "none",
      `${engineName}: margin notes must stay out of the phone reading surface — inline marks carry narrow screens`);

    await page.fill("#composer-text", "");
    if (engineName === "chromium") await verifyRealChromiumReaderScroll(context, page);

    await page.close();
  } finally {
    await context.close();
  }
}

async function verifyRealChromiumReaderScroll(context, page) {
  const client = await context.newCDPSession(page);
  const main = await page.locator("#reader-main").evaluate((element) => {
    element.scrollTop = 0;
    const rect = element.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, startY: rect.bottom - 70, endY: rect.top + 70 };
  });
  await client.send("Input.dispatchTouchEvent", { type: "touchStart",
    touchPoints: [{ id: 61, x: main.x, y: main.startY, radiusX: 4, radiusY: 4, force: 1 }] });
  for (let step = 1; step <= 6; step += 1) {
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ id: 61,
      x: main.x, y: main.startY + (main.endY - main.startY) * step / 6,
      radiusX: 4, radiusY: 4, force: 1 }] });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(100);
  const scrollTop = await page.locator("#reader-main").evaluate((element) => element.scrollTop);
  assert(scrollTop > 80, `chromium: a physical one-finger reader swipe must scroll the document (got ${scrollTop})`);
  await client.detach();
}

async function verifyDesktopReaderLayout(browserEngine) {
  const context = await browserEngine.newContext({ viewport: { width: 1280, height: 900 } });
  try {
    await seedConfiguredBridge(context);
    const page = await context.newPage();
    await routeProvider(page);
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await createDocument(page, "# Desktop reader invariant\n\nThe established desktop layout must remain unchanged.");
    await page.evaluate(() => document.querySelector(".card.current [aria-label=\'Expand document\']").click());
    await page.waitForFunction(() => !document.body.classList.contains("mode-flight"));
    const desktop = await page.evaluate(() => {
      const notes = document.getElementById("margin-notes");
      const main = document.getElementById("reader-main");
      const mainStyle = getComputedStyle(main);
      const column = document.querySelector(".reader-col").getBoundingClientRect();
      const notesRect = notes.getBoundingClientRect();
      const rail = document.getElementById("reader-rail").getBoundingClientRect();
      const workspaceStyle = getComputedStyle(document.getElementById("reader-workspace"));
      const bar = document.getElementById("taskbar").getBoundingClientRect();
      const session = document.getElementById("tb-session").getBoundingClientRect();
      const readerTop = document.getElementById("reader").getBoundingClientRect().top
        + parseFloat(getComputedStyle(document.getElementById("reader")).paddingTop);
      return { notesDisplay: getComputedStyle(notes).display, notesLeft: notesRect.left, notesRight: notesRect.right, columnRight: column.right,
        mainWidth: main.getBoundingClientRect().width, mainRight: main.getBoundingClientRect().right,
        railLeft: rail.left, railRight: rail.right, railWidth: rail.width,
        viewportWidth: innerWidth, barHeight: bar.height, barBottom: bar.bottom, contentTop: readerTop,
        workspaceBorderTopStyle: workspaceStyle.borderTopStyle,
        workspaceBorderTopWidth: parseFloat(workspaceStyle.borderTopWidth),
        sessionRight: session.right,
        doneDisplay: getComputedStyle(document.getElementById("tb-done-pill")).display,
        mainPaddingLeft: parseFloat(mainStyle.paddingLeft) };
    });
    assert.equal(desktop.notesDisplay, "flex", `desktop: the branch rail must be live beside the document (${JSON.stringify(desktop)})`);
    assert(Math.abs(desktop.mainRight - desktop.railLeft) <= 1, `desktop: the document and branch rail must meet without a dead strip (${JSON.stringify(desktop)})`);
    assert(desktop.notesLeft >= desktop.railLeft && desktop.notesRight <= desktop.railRight,
      `desktop: branch cards must stay inside the right rail (${JSON.stringify(desktop)})`);
    assert(desktop.columnRight < desktop.railLeft, `desktop: prose must stay inside the remaining document pane (${JSON.stringify(desktop)})`);
    assert(Math.abs(desktop.mainWidth + desktop.railWidth - desktop.viewportWidth) <= 1,
      `desktop: document plus branch rail must consume exactly the viewport (${JSON.stringify(desktop)})`);
    assert(Math.abs(desktop.viewportWidth - desktop.railRight) <= 1, `desktop: the branch rail must hug the physical right edge (${JSON.stringify(desktop)})`);
    assert(desktop.barHeight < 52, `desktop: the shared taskbar must remain a single compact row (${JSON.stringify(desktop)})`);
    assert(desktop.contentTop >= desktop.barBottom, `desktop: reader content must clear the floating taskbar (${JSON.stringify(desktop)})`);
    assert.equal(desktop.workspaceBorderTopStyle, "solid", `desktop: the Reader workspace must have a continuous top boundary (${JSON.stringify(desktop)})`);
    assert(desktop.workspaceBorderTopWidth > 0, `desktop: the Reader workspace top boundary must remain visible (${JSON.stringify(desktop)})`);
    assert(desktop.viewportWidth - desktop.sessionRight <= 20, `desktop: the session cluster must hug the top-right corner (${JSON.stringify(desktop)})`);
    assert.equal(desktop.doneDisplay, "none", `desktop: Done ends an agent session — it must never render in the web app (${JSON.stringify(desktop)})`);
    assert.equal(desktop.mainPaddingLeft, 48, `desktop: the established reading gutter must stay at 48px`);
    await page.close();
  } finally {
    await context.close();
  }
}

async function verifyRealChromiumTouches(context, page) {
  const client = await context.newCDPSession(page);
  const surfacePoint = await page.locator("#viewport").evaluate((surface) => {
    for (let y = innerHeight - 36; y >= 100; y -= 36) {
      for (let x = innerWidth - 28; x >= 28; x -= 36) {
        const target = document.elementFromPoint(x, y);
        if (target && surface.contains(target)
          && !target.closest(".card") && !target.closest("#taskbar")) return { x, y };
      }
    }
    return null;
  });
  assert(surfacePoint, "chromium: the real-touch fixture needs visible empty canvas");
  const beforePan = await readCanvasView(page);
  const panDelta = { x: -42, y: -58 };
  await client.send("Input.dispatchTouchEvent", { type: "touchStart",
    touchPoints: [{ id: 41, x: surfacePoint.x, y: surfacePoint.y, radiusX: 4, radiusY: 4, force: 1 }] });
  for (let step = 1; step <= 6; step += 1) {
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ id: 41,
      x: surfacePoint.x + panDelta.x * step / 6, y: surfacePoint.y + panDelta.y * step / 6,
      radiusX: 4, radiusY: 4, force: 1 }] });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  const afterPan = await readCanvasView(page);
  assert(Math.abs(afterPan.x - beforePan.x - panDelta.x) < 1
    && Math.abs(afterPan.y - beforePan.y - panDelta.y) < 1,
    `chromium: a physical one-finger drag on empty canvas must pan 1:1 (${JSON.stringify({ beforePan, afterPan })})`);

  const card = await page.locator(".card.root .card-body").evaluate((body) => {
    const rect = body.getBoundingClientRect();
    const left = Math.max(24, rect.left + 24);
    const right = Math.min(innerWidth - 24, rect.right - 24);
    const top = Math.max(90, rect.top + 24);
    const bottom = Math.min(innerHeight - 24, rect.bottom - 24);
    return { left, right, top, bottom, x: (left + right) / 2, y: (top + bottom) / 2 };
  });
  assert(card.right - card.left > 120 && card.bottom - card.top > 120,
    `chromium: the real-touch fixture needs a visible card body (${JSON.stringify(card)})`);

  const beforeScrollView = await readCanvasView(page);
  const beforeScrollTop = await page.locator(".card.root .card-body").evaluate((body) => body.scrollTop);
  const scrollStartY = Math.min(card.bottom - 20, card.y + 60);
  const scrollEndY = Math.max(card.top + 20, scrollStartY - 120);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart",
    touchPoints: [{ id: 42, x: card.x, y: scrollStartY, radiusX: 4, radiusY: 4, force: 1 }] });
  for (let step = 1; step <= 6; step += 1) {
    const y = scrollStartY + (scrollEndY - scrollStartY) * step / 6;
    await client.send("Input.dispatchTouchEvent", { type: "touchMove",
      touchPoints: [{ id: 42, x: card.x, y, radiusX: 4, radiusY: 4, force: 1 }] });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await page.waitForTimeout(80);
  const afterScrollTop = await page.locator(".card.root .card-body").evaluate((body) => body.scrollTop);
  const afterScrollView = await readCanvasView(page);
  assert(afterScrollTop > beforeScrollTop + 30,
    `chromium: a physical one-finger swipe inside a card must scroll it (${beforeScrollTop} -> ${afterScrollTop})`);
  assert(Math.abs(afterScrollView.x - beforeScrollView.x) < 0.01
    && Math.abs(afterScrollView.y - beforeScrollView.y) < 0.01
    && Math.abs(afterScrollView.scale - beforeScrollView.scale) < 0.001,
    `chromium: a physical card swipe must not move the camera`);

  const beforePinch = await readCanvasView(page);
  const centerX = card.x;
  const centerY = card.y;
  const startHalfSpan = Math.min(42, (card.right - card.left) / 4);
  const endHalfSpan = Math.min(65, (card.right - card.left) / 2 - 8);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [
    { id: 51, x: centerX - startHalfSpan, y: centerY, radiusX: 4, radiusY: 4, force: 1 },
    { id: 52, x: centerX + startHalfSpan, y: centerY, radiusX: 4, radiusY: 4, force: 1 },
  ] });
  for (let step = 1; step <= 6; step += 1) {
    const halfSpan = startHalfSpan + (endHalfSpan - startHalfSpan) * step / 6;
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [
      { id: 51, x: centerX - halfSpan, y: centerY, radiusX: 4, radiusY: 4, force: 1 },
      { id: 52, x: centerX + halfSpan, y: centerY, radiusX: 4, radiusY: 4, force: 1 },
    ] });
  }
  const afterPinch = await readCanvasView(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  assert(afterPinch.scale > beforePinch.scale * 1.35,
    `chromium: a physical two-finger spread inside a card must zoom the canvas (${beforePinch.scale} -> ${afterPinch.scale})`);
  const anchorX = (centerX - beforePinch.x) / beforePinch.scale;
  const anchorY = (centerY - beforePinch.y) / beforePinch.scale;
  assert(Math.abs(anchorX * afterPinch.scale + afterPinch.x - centerX) < 1
    && Math.abs(anchorY * afterPinch.scale + afterPinch.y - centerY) < 1,
    `chromium: a physical pinch must keep the content under its midpoint stable`);
  await client.detach();
}

async function readCanvasView(page) {
  return page.locator("#world").evaluate((world) => {
    const matrix = new DOMMatrixReadOnly(getComputedStyle(world).transform);
    return { x: matrix.e, y: matrix.f, scale: matrix.a };
  });
}

async function verifyMobileSelectionSurface(browserEngine, engineName) {
  const context = await browserEngine.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
  });
  await seedConfiguredBridge(context);
  try {
    const canvasPage = await context.newPage();
    await routeProvider(canvasPage, {
      streams: [["# Mobile custom branch\n", "Mobile custom question completed."]],
      providerDelayMs: 220,
    });
    await canvasPage.goto(baseUrl, { waitUntil: "networkidle" });
    await createDocument(canvasPage, "# Mobile selection\n\nLong-press selection should open a reliable action sheet.");

    await canvasPage.evaluate(() => {
      const root = document.querySelector(".card .doc-content[data-node-id]");
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        const start = node.nodeValue.indexOf("Long-press selection");
        if (start < 0) continue;
        const range = document.createRange();
        range.setStart(node, start);
        range.setEnd(node, start + "Long-press selection".length);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return;
      }
      throw new Error("Mobile selection fixture text not found");
    });
    await canvasPage.waitForSelector("#ask.visible.mobile-sheet");

    const initial = await canvasPage.locator("#ask").evaluate((surface) => {
      const rect = surface.getBoundingClientRect();
      const viewport = window.visualViewport;
      const input = document.getElementById("ask-text");
      const lenses = Array.from(surface.querySelectorAll(".lens"));
      return {
        active: document.activeElement?.id || "",
        placement: surface.dataset.placement,
        selection: window.getSelection().toString(),
        rect: { left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom },
        viewport: { left: viewport.offsetLeft, right: viewport.offsetLeft + viewport.width, top: viewport.offsetTop, bottom: viewport.offsetTop + viewport.height },
        inputFont: parseFloat(getComputedStyle(input).fontSize),
        lensColumns: getComputedStyle(document.getElementById("ask-actions")).gridTemplateColumns.split(" ").length,
        lensMinHeight: Math.min(...lenses.map((lens) => lens.getBoundingClientRect().height)),
        keyHintsHidden: lenses.every((lens) => getComputedStyle(lens.querySelector("kbd")).display === "none"),
      };
    });
    assert.notEqual(initial.active, "ask-text", `${engineName}: mobile selection must not summon the keyboard before the user asks a custom question`);
    assert.equal(initial.placement, "top-center", `${engineName}: mobile selection actions should anchor to the visual viewport bottom`);
    assert.equal(initial.selection, "Long-press selection", `${engineName}: opening the mobile sheet must preserve the selected text`);
    assert(initial.rect.left >= initial.viewport.left && initial.rect.right <= initial.viewport.right, `${engineName}: mobile selection sheet must fit the visual viewport (${JSON.stringify(initial)})`);
    assert(initial.rect.top >= initial.viewport.top && initial.rect.bottom <= initial.viewport.bottom, `${engineName}: mobile selection sheet must stay visible (${JSON.stringify(initial)})`);
    assert(initial.inputFont >= 16, `${engineName}: mobile custom-question input must not trigger iOS focus zoom`);
    assert.equal(initial.lensColumns, 2, `${engineName}: mobile lenses should use a thumb-friendly two-column grid`);
    assert(initial.lensMinHeight >= 44, `${engineName}: mobile lens targets must be at least 44px tall (got ${initial.lensMinHeight})`);
    assert.equal(initial.keyHintsHidden, true, `${engineName}: desktop keyboard shortcut hints should be hidden on touch surfaces`);

    await assertSelectionPopoverUsable(canvasPage);
    await canvasPage.click("#ask-text", { timeout: 4_000 });
    await canvasPage.fill("#ask-text", "Why is this reliable?");
    await canvasPage.setViewportSize({ width: 390, height: 430 });
    await canvasPage.waitForFunction(() => {
      const surface = document.getElementById("ask").getBoundingClientRect();
      const viewport = window.visualViewport;
      return document.activeElement?.id === "ask-text" && surface.top >= viewport.offsetTop && surface.bottom <= viewport.offsetTop + viewport.height;
    });
    assert.equal(await canvasPage.evaluate(() => window.visualViewport?.scale), 1, `${engineName}: focusing the mobile question field must not zoom the page`);
    const commitMinHeight = await canvasPage.locator("#ask .ask-commit").evaluateAll((buttons) => Math.min(...buttons.map((button) => button.getBoundingClientRect().height)));
    assert(commitMinHeight >= 44, `${engineName}: mobile Note/Ask targets must be at least 44px tall (got ${commitMinHeight})`);
    assert.deepEqual(await canvasPage.locator("#ask .ask-commit kbd").evaluateAll((chips) => chips.map((chip) => getComputedStyle(chip).display !== "none")),
      [true, true], `${engineName}: mobile commit chips must stay visible`);
    await assertSelectionPopoverUsable(canvasPage);
    await canvasPage.click('#ask .ask-commit[data-commit="ask"]', { timeout: 4_000 });
    await canvasPage.waitForSelector("#ask", { state: "hidden" });
    await canvasPage.locator(".card:not(.root)", { hasText: "Mobile custom question completed." }).waitFor();
    await canvasPage.close();

    // WebKit's automation layer cannot attach a synthetic Selection inside the
    // overflowed reader (native long-press handles are not exposed). Its true-
    // mobile canvas flow above still covers the shared sheet and iOS viewport;
    // Chromium exercises the reader's touchend path end to end below.
    if (engineName === "webkit") return;

    const readerPage = await context.newPage();
    await routeProvider(readerPage, {
      streams: [["# Mobile lens branch\n", "Mobile lens action completed."]],
      providerDelayMs: 220,
    });
    await readerPage.goto(baseUrl, { waitUntil: "networkidle" });
    await createDocument(readerPage, "# Mobile reader selection\n\nTouch selection should open a **reliable action sheet**.");
    await readerPage.evaluate(() => document.querySelector(".card.current [aria-label=\'Expand document\']").click());
    await readerPage.waitForFunction(() => !document.body.classList.contains("mode-flight"));
    await readerPage.waitForFunction(() => !document.body.classList.contains("mode-canvas"));
    await readerPage.evaluate(() => {
      const node = document.querySelector("#reader-main strong")?.firstChild;
      if (!node) throw new Error("Mobile reader selection fixture text not found");
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      node.parentElement.dispatchEvent(new Event("touchend", { bubbles: true }));
    });
    await readerPage.waitForSelector("#ask.visible.mobile-sheet");
    assert.equal(await readerPage.evaluate(() => window.getSelection().toString()), "reliable action sheet", `${engineName}: reader selection should open the sheet without collapsing the range`);
    const sidebarBranchCount = await readerPage.locator(".side-item").count();
    await readerPage.click('#ask .lens[data-lens="explain"]');
    await readerPage.waitForSelector("#ask:not(.visible)");
    await readerPage.waitForFunction((before) => document.querySelectorAll(".side-item").length > before, sidebarBranchCount);
    await readerPage.waitForFunction(() => Array.from(document.querySelectorAll(".side-item")).some((item) => !item.classList.contains("pending")));
    // Margin notes stay off the phone reading surface, but the note still
    // carries its lens and selected context for wider screens.
    assert.match(await readerPage.locator("#margin-notes .side-item").last().evaluate((tile) => tile.textContent),
      /Explain[\s\S]*reliable action sheet/i, `${engineName}: the reader lens action should retain its lens and selected context`);
    assert(await readerPage.locator("#reader-main mark[data-child]").count() >= 1,
      `${engineName}: the lens branch must leave an inline mark as the phone affordance`);
    await readerPage.close();
  } finally {
    await context.close();
  }
}

async function verifyCardMenu() {
  const context = await browser.newContext();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: baseUrl });
  await seedConfiguredBridge(context);
  const page = await context.newPage();
  await routeProvider(page, {
    streams: [
      ["# Alpha branch\n", "Alpha branch markdown body."],
      ["# Beta branch\n", "Beta branch markdown body."],
      ["# Alpha descendant\n", "The descendant stays tidy under its parent."],
    ],
  });
  try {
    await page.goto(baseUrl, { waitUntil: "networkidle" });
    await createDocument(page, "# Card menu fixture\n\nAlpha anchor starts one branch.\n\nBeta anchor starts its sibling.");
    const rootCard = page.locator(".card.root");
    const rootId = await rootCard.getAttribute("data-id");

    await selectText(page, "Alpha anchor");
    await page.locator("#ask").locator("#ask-text").fill("Why alpha?");
    await page.locator("#ask").locator('[data-commit="ask"]').click();
    const alphaCard = page.locator('.card:not(.root)', { hasText: "Alpha branch markdown body." });
    await alphaCard.waitFor();
    const alphaId = await alphaCard.getAttribute("data-id");

    await selectText(page, "Beta anchor");
    await page.locator("#ask").locator("#ask-text").fill("Why beta?");
    await page.locator("#ask").locator('[data-commit="ask"]').click();
    const betaCard = page.locator('.card:not(.root)', { hasText: "Beta branch markdown body." });
    await betaCard.waitFor();
    const betaId = await betaCard.getAttribute("data-id");

    await zoomToFit(page);
    await page.waitForTimeout(350);
    await alphaCard.locator(".nc-handle").focus();
    await page.keyboard.press("Enter");
    await alphaCard.locator(".nc-inner textarea").fill("Add one descendant.");
    await alphaCard.locator(".nc-inner textarea").press("Control+Enter");
    const descendantCard = page.locator('.card:not(.root)', { hasText: "The descendant stays tidy under its parent." });
    await descendantCard.waitFor();
    const descendantId = await descendantCard.getAttribute("data-id");
    await zoomToFit(page);
    await page.waitForTimeout(350);

    const cardMenu = page.locator("#cardmenu");
    const alphaTrigger = alphaCard.locator(".card-more");
    assert.deepEqual(await alphaCard.locator(".card-head .card-btn").evaluateAll((buttons) => buttons.map((button) => ({
      name: button.getAttribute("aria-label"), glyph: button.querySelector("svg")?.getBoundingClientRect().width,
    }))), [
      { name: "Collapse card", glyph: 16 },
      { name: "Expand document", glyph: 16 },
      { name: "Card menu", glyph: 16 },
    ], "card headers should expose three size-matched controls with the ⋮ menu last, in real DOM order");
    await alphaTrigger.focus();
    await page.keyboard.press("Enter");
    await cardMenu.waitFor({ state: "visible" });
    await page.waitForFunction(() => document.activeElement?.id === "cm-textdown");
    await page.waitForTimeout(160);
    const anchorState = await page.evaluate((id) => {
      const trigger = document.querySelector(`.card[data-id="${id}"] .card-more`);
      const menu = document.getElementById("cardmenu");
      const a = trigger.getBoundingClientRect(), m = menu.getBoundingClientRect();
      return { controls: trigger.getAttribute("aria-controls"), expanded: trigger.getAttribute("aria-expanded"),
        placement: menu.dataset.placement, endOffset: Math.abs(a.right - m.right),
        gap: menu.dataset.placement.startsWith("top") ? a.top - m.bottom : m.top - a.bottom,
        tokenGap: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--surface-gap")) };
    }, alphaId);
    assert.equal(anchorState.controls, "cardmenu");
    assert.equal(anchorState.expanded, "true");
    assert.match(anchorState.placement, /^(?:top|bottom)-end$/);
    assert(anchorState.endOffset < 1 && Math.abs(anchorState.gap - anchorState.tokenGap) < 1,
      `card menu should stay end-aligned to its card trigger (${JSON.stringify(anchorState)})`);
    await page.keyboard.press("Escape");
    await cardMenu.waitFor({ state: "hidden" });
    assert.equal(await page.evaluate(() => document.activeElement?.classList.contains("card-more")), true,
      "Card menu Escape should restore focus to its own trigger");

    await rootCard.locator(".card-more").click();
    await cardMenu.waitFor({ state: "visible" });
    assert.equal(await cardMenu.locator("#cm-delete").isVisible(), false, "the root card menu should omit Delete branch");
    assert.equal(await cardMenu.locator("#cm-pin").isVisible(), true, "the root card must offer window pinning");
    await page.keyboard.press("Escape");

    await alphaTrigger.click();
    await cardMenu.waitFor({ state: "visible" });
    assert.equal(await cardMenu.locator("#cm-pin").isVisible(), true, "a connected branch card must offer window pinning");
    await page.keyboard.press("Escape");

    await alphaTrigger.click();
    await cardMenu.locator("#cm-textup").click();
    assert.deepEqual(await page.evaluate(({ alphaId, betaId }) => [alphaId, betaId].map((id) =>
      parseFloat(getComputedStyle(document.querySelector(`.card[data-id="${id}"] .doc-content`)).fontSize)), { alphaId, betaId }), [15, 14],
    "A+ should enlarge only the card whose menu is open");
    assert.equal(await page.evaluate(() => localStorage.getItem("rh-reading-scale")), null,
      "per-node text size should create no global localStorage override");
    await page.keyboard.press("Escape");
    await page.waitForFunction(async ({ alphaId, betaId }) => {
      const hole = await window.__rabbitholeTest.readStoredHole();
      return hole.nodes.find((node) => node.id === alphaId)?.font_scale === 1.1
        && hole.nodes.find((node) => node.id === betaId)?.font_scale === 1;
    }, { alphaId, betaId });
    await page.waitForTimeout(1000);
    assert.equal(await page.evaluate(async (id) => (await window.__rabbitholeTest.readStoredHole()).nodes.find((node) => node.id === id)?.font_scale, alphaId), 1.1,
      "the node scale should remain stable after debounced saves settle");
    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(`.card[data-id="${alphaId}"] .doc-content`);
    const reloadedScaleState = await page.evaluate(async ({ alphaId, betaId }) => ({
      rendered: [alphaId, betaId].map((id) => parseFloat(getComputedStyle(document.querySelector(`.card[data-id="${id}"] .doc-content`)).fontSize)),
      stored: (await window.__rabbitholeTest.readStoredHole()).nodes.filter((node) => node.id === alphaId || node.id === betaId).map((node) => ({ id: node.id, scale: node.font_scale })),
      portable: (await window.__rabbitholeTest.exportPortable()).hole.nodes.filter((node) => node.id === alphaId || node.id === betaId).map((node) => ({ id: node.id, scale: node.font_scale })),
    }), { alphaId, betaId });
    assert.deepEqual(reloadedScaleState.rendered, [15, 14],
      `the selected card's font_scale should survive reload without affecting its sibling (${JSON.stringify(reloadedScaleState)})`);

    await page.locator(`.card[data-id="${alphaId}"]`).locator('[aria-label="Expand document"]').click();
    await page.waitForSelector("body:not(.mode-canvas)");
    assert.equal(await page.locator("#reader-main").locator(".doc-content").evaluate((doc) => parseFloat(getComputedStyle(doc).fontSize)), 19,
      "the reader should render the maximized card's font_scale");
    await page.locator("#taskbar").locator("#r-textdown").click();
    assert.equal(await page.locator("#reader-main").locator(".doc-content").evaluate((doc) => parseFloat(getComputedStyle(doc).fontSize)), 17,
      "the reader taskbar should edit the same node font_scale");
    await page.waitForFunction(async (id) => (await window.__rabbitholeTest.readStoredHole()).nodes.find((node) => node.id === id)?.font_scale === 1, alphaId);
    await page.locator("#taskbar").locator("#reader-restore").click();
    await page.waitForSelector("body.mode-canvas");

    const storedAlpha = await page.evaluate(async (id) => (await window.__rabbitholeTest.readStoredHole()).nodes.find((node) => node.id === id), alphaId);
    const expectedMarkdown = "# " + storedAlpha.title + "\n\n> Asked about: “" + storedAlpha.origin.selected_text + "” — " + storedAlpha.origin.question + "\n\n" + storedAlpha.markdown.trim() + "\n";
    await page.locator(`.card[data-id="${alphaId}"]`).locator(".card-more").click();
    await cardMenu.locator("#cm-copy").click();
    await page.waitForFunction(async (expected) => (await navigator.clipboard.readText()) === expected, expectedMarkdown);
    assert.equal(await page.evaluate(() => navigator.clipboard.readText()), expectedMarkdown,
      "Copy as Markdown should copy only the menu's node through the shared document builder");

    await page.locator(`.card[data-id="${alphaId}"]`).locator(".card-more").click();
    await cardMenu.locator("#cm-rename").click();
    const alphaTitle = page.locator(`.card[data-id="${alphaId}"]`).locator(".card-title");
    assert.deepEqual(await alphaTitle.evaluate((title) => ({ editable: title.getAttribute("contenteditable"), focused: document.activeElement === title })),
      { editable: "plaintext-only", focused: true }, "Rename should enter the existing title editor with its caret focused");
    await page.keyboard.press("Escape");

    const renderedFlags = () => page.evaluate(({ alphaId, descendantId }) => [alphaId, descendantId].map((id) =>
      document.querySelector(`.card[data-id="${id}"]`).classList.contains("collapsed")), { alphaId, descendantId });
    const waitStored = (alpha, descendant) => waitForStoredHole(page, (hole) =>
      !!hole.nodes.find((node) => node.id === alphaId)?.collapsed === alpha
        && !!hole.nodes.find((node) => node.id === descendantId)?.collapsed === descendant,
    `collapse state ${alpha}/${descendant}`);
    const openCardMenuOn = async (id) => {
      await page.locator(`.card[data-id="${id}"]`).locator(".card-more").click();
      await cardMenu.waitFor({ state: "visible" });
      return cardMenu.locator('[id^="cm-collapse"]:visible .sm-label').allInnerTexts();
    };
    const pickCollapse = async (menu, id) => {
      await menu.locator(`#${id}`).click();
      await menu.waitFor({ state: "hidden" });
    };

    const branchScreenPositions = () => page.evaluate(({ alphaId, descendantId, betaId }) =>
      Object.fromEntries([alphaId, descendantId, betaId].map((id) => {
        const rect = document.querySelector(`.card[data-id="${id}"]`).getBoundingClientRect();
        return [id, { x: rect.x, y: rect.y }];
      })), { alphaId, descendantId, betaId });

    // Shift extends a header drag from one window to its whole descendant tree.
    // An unrelated sibling remains exactly where it was.
    const beforeBranchDrag = await branchScreenPositions();
    const alphaHeadBox = await page.locator(`.card[data-id="${alphaId}"] .card-head`).boundingBox();
    await page.keyboard.down("Shift");
    await page.mouse.move(alphaHeadBox.x + 70, alphaHeadBox.y + alphaHeadBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(alphaHeadBox.x + 130, alphaHeadBox.y + alphaHeadBox.height / 2 + 45, { steps: 4 });
    await page.mouse.up();
    await page.keyboard.up("Shift");
    const afterBranchDrag = await branchScreenPositions();
    const alphaDelta = { x: afterBranchDrag[alphaId].x - beforeBranchDrag[alphaId].x,
      y: afterBranchDrag[alphaId].y - beforeBranchDrag[alphaId].y };
    const descendantDelta = { x: afterBranchDrag[descendantId].x - beforeBranchDrag[descendantId].x,
      y: afterBranchDrag[descendantId].y - beforeBranchDrag[descendantId].y };
    assert(Math.abs(alphaDelta.x - 60) < 2 && Math.abs(alphaDelta.y - 45) < 2,
      `Shift-drag should move the grabbed parent with the pointer (${JSON.stringify(alphaDelta)})`);
    assert(Math.abs(descendantDelta.x - alphaDelta.x) < 1 && Math.abs(descendantDelta.y - alphaDelta.y) < 1,
      `Shift-drag should preserve every descendant's offset (${JSON.stringify({ alphaDelta, descendantDelta })})`);
    assert.deepEqual(afterBranchDrag[betaId], beforeBranchDrag[betaId], "Shift-drag should leave unrelated windows fixed");

    const collapseButton = page.locator(`.card[data-id="${alphaId}"] .card-collapse`);
    assert.deepEqual(await collapseButton.evaluate((button) => ({
      popup: button.getAttribute("aria-haspopup"), controls: button.getAttribute("aria-controls"),
    })), { popup: null, controls: null }, "the direct collapse control should no longer advertise a context menu");

    // An ordinary click remains scoped to this card only.
    await collapseButton.click();
    assert.deepEqual(await renderedFlags(), [true, false], "Collapse should fold the card and nothing under it");
    assert.equal(await page.locator(`.card[data-id="${descendantId}"]`).isVisible(), true,
      "collapsing one card should leave its descendants visible");
    assert.deepEqual(await page.evaluate(({ alphaId, descendantId }) => ({
      parent: document.querySelectorAll(`#edges path[data-child="${alphaId}"]`).length,
      child: document.querySelectorAll(`#edges path[data-child="${descendantId}"]`).length,
      overflow: getComputedStyle(document.querySelector(`.card[data-id="${alphaId}"]`)).overflow,
    }), { alphaId, descendantId }), { parent: 1, child: 1, overflow: "hidden" },
    "a collapsed card should retain both chain connectors and clip its header to the rounded border");
    await waitStored(true, false);
    await page.locator(`.card[data-id="${alphaId}"] .card-collapse`).click();
    assert.deepEqual(await renderedFlags(), [false, false], "Expand should restore the card only");
    await waitStored(false, false);

    // Right-click directly toggles the entire branch. Its descendant headers
    // become a compact, depth-indented stack while the root stays anchored.
    const arrangedPositions = await page.evaluate(({ alphaId, descendantId }) => Object.fromEntries(
      [alphaId, descendantId].map((id) => {
        const card = document.querySelector(`.card[data-id="${id}"]`);
        return [id, { left: card.style.left, top: card.style.top }];
      })), { alphaId, descendantId });
    await collapseButton.click({ button: "right" });
    assert.equal(await page.locator("#collapsemenu").count(), 0, "right-click collapse should have no menu surface");
    assert.deepEqual(await renderedFlags(), [true, true], "right-click should fold the card and its descendant");
    const compactState = await page.evaluate(({ alphaId, descendantId }) => {
      const parent = document.querySelector(`.card[data-id="${alphaId}"]`);
      const child = document.querySelector(`.card[data-id="${descendantId}"]`);
      return {
        parent: { x: parseFloat(parent.style.left), y: parseFloat(parent.style.top), h: parent.offsetHeight },
        child: { x: parseFloat(child.style.left), y: parseFloat(child.style.top) },
      };
    }, { alphaId, descendantId });
    assert.equal(compactState.child.x - compactState.parent.x, 24, "the compact stack should indent one hierarchy level by 24px");
    assert.equal(compactState.child.y - compactState.parent.y - compactState.parent.h, 12,
      "collapsed headers should retain a deliberate 12px breathing gap");
    await waitStored(true, true);
    await waitForStoredHole(page, (hole) => hole.nodes.find((entry) => entry.id === alphaId)
      ?.extensions?.canvas?.collapse_stack?.version === 1, "compact branch restore point");

    await page.reload({ waitUntil: "networkidle" });
    await page.waitForSelector(`.card[data-id="${alphaId}"].collapsed`);
    assert.deepEqual(await renderedFlags(), [true, true], "the compact collapsed branch should survive a reload");
    await collapseButton.click({ button: "right" });
    assert.deepEqual(await renderedFlags(), [false, false], "a second right-click should expand the entire branch");
    assert.deepEqual(await page.evaluate(({ alphaId, descendantId }) => Object.fromEntries(
      [alphaId, descendantId].map((id) => {
        const card = document.querySelector(`.card[data-id="${id}"]`);
        return [id, { left: card.style.left, top: card.style.top }];
      })), { alphaId, descendantId }), arrangedPositions,
    "expanding the branch should restore its hand-arranged coordinates exactly");
    await waitStored(false, false);

    // The three explicit scopes remain in the ⋯ menu as the keyboard and touch
    // path, in their own divider-fenced group.
    assert.deepEqual(await openCardMenuOn(alphaId), ["Collapse", "Collapse branch", "Collapse children"],
      "the card menu should retain all three collapse scopes");
    assert.deepEqual(await page.evaluate(() => ({
      before: document.getElementById("cm-collapse").previousElementSibling.className,
      after: document.getElementById("cm-collapse-children").nextElementSibling.className,
    })), { before: "sm-sep", after: "sm-sep cm-delete-sep" },
    "the fold group should sit in its own section between menu dividers");
    await pickCollapse(cardMenu, "cm-collapse-children");
    assert.deepEqual(await renderedFlags(), [false, true], "the card menu's children fold should be descendants-only too");
    await waitStored(false, true);
    assert.deepEqual(await openCardMenuOn(alphaId), ["Collapse", "Collapse branch", "Expand children"]);
    await pickCollapse(cardMenu, "cm-collapse-children");
    await waitStored(false, false);
    await openCardMenuOn(alphaId);
    await pickCollapse(cardMenu, "cm-collapse-branch");
    assert.deepEqual(await renderedFlags(), [true, true], "the menu's branch row should use the same compact deep-collapse path");
    await openCardMenuOn(alphaId);
    assert.deepEqual(await cardMenu.locator('[id^="cm-collapse"]:visible .sm-label').allInnerTexts(),
      ["Expand", "Expand branch", "Expand children"], "the fully collapsed branch should expose symmetric expansion labels");
    await pickCollapse(cardMenu, "cm-collapse-branch");
    assert.deepEqual(await renderedFlags(), [false, false]);
    await openCardMenuOn(alphaId);
    await pickCollapse(cardMenu, "cm-collapse");
    assert.deepEqual(await renderedFlags(), [true, false], "the card menu's first row should fold the card alone");
    await waitStored(true, false);
    assert.deepEqual(await openCardMenuOn(alphaId), ["Expand", "Collapse branch", "Collapse children"]);
    await pickCollapse(cardMenu, "cm-collapse");
    await waitStored(false, false);
    assert.deepEqual(await openCardMenuOn(descendantId), ["Collapse"],
      "a childless card menu should keep only the row about the card itself");
    await page.keyboard.press("Escape");
    await cardMenu.waitFor({ state: "hidden" });

    // The ⋮ is a permanent part of the header, not a hover reveal.
    assert.deepEqual(await page.evaluate((id) => {
      const card = document.querySelector(`.card[data-id="${id}"]`);
      return [card.querySelector(".card-more"), card.querySelector(".card-act-divider")]
        .map((el) => getComputedStyle(el).opacity);
    }, alphaId), ["1", "1"],
    "the card menu button and its divider should be fully opaque without hover");

    const alphaCollapse = page.locator(`.card[data-id="${alphaId}"]`).locator('[aria-label="Collapse card"]');
    await alphaCollapse.click({ modifiers: ["Alt"] });
    assert.deepEqual(await renderedFlags(), [true, false], "every left-click modifier should keep collapse scoped to one card");
    await page.locator(`.card[data-id="${alphaId}"]`).locator('[aria-label="Expand card"]').click();

    await page.locator(`.card[data-id="${betaId}"]`).locator(".card-more").click();
    await cardMenu.locator("#cm-delete").click();
    await page.waitForSelector(`.card[data-id="${betaId}"]`, { state: "detached" });
    const undoToast = page.locator("#branch-undo");
    await undoToast.waitFor({ state: "visible" });
    await undoToast.locator("[data-notice-action]").click();
    await page.waitForSelector(`.card[data-id="${betaId}"]`);
    assert.equal(await page.locator(`.card[data-id="${betaId}"]`).count(), 1,
      "Delete branch should remove through the existing undoable branch lifecycle");

    const frozenHtml = await page.evaluate(() => window.__rabbitholeTest.exportSnapshot());
    const frozenPage = await context.newPage();
    await frozenPage.setContent(frozenHtml, { waitUntil: "load" });
    const frozenCard = frozenPage.locator(`.card[data-id="${alphaId}"]`);
    const frozenMenu = frozenPage.locator("#cardmenu");
    await frozenCard.locator(".card-more").focus();
    await frozenPage.keyboard.press("Enter");
    await frozenMenu.waitFor({ state: "visible" });
    assert.equal(await frozenMenu.locator(".cm-size-label").innerText(), "Text size");
    assert.deepEqual(await frozenMenu.locator('[role="menuitem"]:visible').evaluateAll((items) => items.map((item) => item.id)),
      ["cm-textdown", "cm-textreset", "cm-textup", "cm-copy", "cm-collapse", "cm-collapse-branch", "cm-collapse-children"],
      "a frozen card menu keeps the ways of looking — the whole fold group included — and drops the ways of changing");
    await frozenPage.close();

    assert(rootId && descendantId, "the card-menu fixture should retain its root and descendant identities");
    console.log("ok web app: shared card menu, direct reversible branch collapse, Shift-drag, frozen visibility, and undo");
  } finally {
    await context.close();
  }
}

async function verifyCanvasBranching() {
  const context = await browser.newContext();
  await seedConfiguredBridge(context);
  const page = await context.newPage();
  const requests = [];
  let providerCalls = 0;
  page.on("request", (request) => requests.push(request.url()));
  await routeProvider(page, {
    onProviderCall: () => { providerCalls += 1; },
    streams: [
      [
        "# Card follow-up\n",
        "Card drawer keyboard submission created this follow-up child.",
      ],
      [
        "# Euler branch\n",
        "Euler identity connects rotation, growth, and zero in one compact statement.\n\n",
        "```show\n<style>.flow{display:grid;gap:8px}.box{border:1px solid var(--border);padding:8px;border-radius:6px}</style><div class='flow'><div class='box'>rotation</div><div class='box'>cancellation</div></div>\n```\n",
      ],
      [
        "# Deeper link\n",
        "Second branch explains the geometric view: multiplication by $e^{i\\theta}$ rotates a point on the complex plane.",
      ],
    ],
    providerDelayMs: 220,
  });

  await page.goto(baseUrl, { waitUntil: "networkidle" });
  await page.keyboard.press("Escape");
  await page.waitForSelector("#composer-modal[hidden]", { state: "attached" });
  await page.click("#t-settings");
  await page.waitForTimeout(140);
  const toolbarAlignment = await page.evaluate(() => {
    const settings = document.getElementById("t-settings").getBoundingClientRect();
    const theme = document.getElementById("t-theme").getBoundingClientRect();
    return { settingsTop: settings.top, themeTop: theme.top, settingsHeight: settings.height, themeHeight: theme.height };
  });
  assert(Math.abs(toolbarAlignment.settingsTop - toolbarAlignment.themeTop) < 0.5, "settings control should align with toolbar peers");
  assert.equal(toolbarAlignment.settingsHeight, toolbarAlignment.themeHeight, "settings control should match toolbar peer height");
  /* Settings is a centered modal sheet, not an anchored popover: fixed 640px
     width, 176px sidebar, one fixed height every section shares, and a scrim
     you can still read the canvas through while appearance changes land
     behind it. */
  const sheetStandard = await page.evaluate(() => {
    const sheet = document.getElementById("settings-sheet");
    const scrim = document.getElementById("settings-sheet-scrim");
    const rect = sheet.getBoundingClientRect();
    const styles = getComputedStyle(sheet);
    const scrimStyles = getComputedStyle(scrim);
    return {
      width: Math.round(rect.width),
      sidebar: Math.round(document.querySelector(".settings-sheet-side").getBoundingClientRect().width),
      offCenterX: Math.abs((rect.left + rect.right) / 2 - innerWidth / 2),
      offCenterY: Math.abs((rect.top + rect.bottom) / 2 - innerHeight / 2),
      height: rect.height,
      expectedHeight: Math.min(480, innerHeight - 96),
      radius: styles.borderTopLeftRadius,
      shadow: styles.boxShadow,
      role: sheet.getAttribute("role"),
      modal: sheet.getAttribute("aria-modal"),
      labelledby: sheet.getAttribute("aria-labelledby"),
      title: document.getElementById("settings-sheet-title").textContent,
      scrimBackdrop: scrimStyles.backdropFilter || scrimStyles.webkitBackdropFilter,
      scrimBackground: scrimStyles.backgroundColor,
      nav: [...document.querySelectorAll("[data-settings-section]")].map((item) => item.textContent),
      identity: [...document.querySelectorAll(".settings-sheet-identity span")].map((span) => span.textContent),
      paneTitle: document.getElementById("settings-pane-title").textContent,
    };
  });
  assert.equal(sheetStandard.width, 640, "the settings sheet is a fixed 640px column");
  assert.equal(sheetStandard.sidebar, 176, "the settings sidebar is 176px");
  assert(sheetStandard.offCenterX < 1 && sheetStandard.offCenterY < 1, `settings should be centered, off by ${sheetStandard.offCenterX},${sheetStandard.offCenterY}px`);
  assert(Math.abs(sheetStandard.height - sheetStandard.expectedHeight) < 1, `the sheet keeps one fixed height so no section can move the frame (got ${sheetStandard.height}, wanted ${sheetStandard.expectedHeight})`);
  assert.equal(sheetStandard.radius, "12px", "the sheet uses the popover radius token");
  assert.notEqual(sheetStandard.shadow, "none", "the sheet carries the modal shadow");
  assert.equal(sheetStandard.role, "dialog");
  assert.equal(sheetStandard.modal, "true");
  assert.equal(sheetStandard.labelledby, "settings-sheet-title");
  assert.equal(sheetStandard.title, "Settings");
  assert.match(sheetStandard.scrimBackdrop, /blur/, "the scrim blurs the canvas behind it");
  assert.match(sheetStandard.scrimBackground, /^rgba\(/, "the scrim stays translucent so appearance changes read through");
  assert.deepEqual(sheetStandard.nav, ["Appearance", "Quick questions", "Model"], "the web host registers Model beside the shared Appearance and Quick questions sections");
  assert.deepEqual(sheetStandard.identity, ["Rabbithole", "Web"], "the sidebar footer names the product and the host");
  assert.equal(sheetStandard.paneTitle, "Appearance", "the gear lands on Appearance");
  assert.equal(await page.getAttribute("#t-settings", "aria-haspopup"), "dialog");

  // Appearance: three-state theme and a global reading size that composes with
  // each card's own font scale.
  assert.deepEqual(await page.locator("[data-theme-choice]").allTextContents(), ["Light", "Dark", "System"]);
  // Every row carries a one-line sub describing the effect, not the mechanism.
  assert.equal(await page.locator("#settings-theme-row .settings-sheet-sub").innerText(), "What the canvas follows.");
  assert.equal(await page.locator("#settings-reading-size-row .settings-sheet-sub").innerText(), "Scales every card; each can fine-tune.");
  assert.equal(await page.locator("[data-reading-reset]").isVisible(), false, "Reset appears only when the size is not 100%");
  await page.click('[data-reading-step="1"]');
  assert.equal(await page.locator("[data-reading-value]").innerText(), "110%");
  assert.equal(await page.locator("[data-reading-reset]").isVisible(), true);
  assert.equal(await page.evaluate(() => localStorage.getItem("rh-reading-scale")), "1.1", "the global reading size lives in localStorage, never in the hole");
  await page.click("[data-reading-reset]");
  assert.equal(await page.locator("[data-reading-value]").innerText(), "100%");
  await page.click('[data-theme-choice="dark"]');
  assert.equal(await page.evaluate(() => document.documentElement.getAttribute("data-theme")), "dark");
  assert.equal(await page.evaluate(() => localStorage.getItem("rh-theme")), "dark");
  await page.click('[data-theme-choice="system"]');
  assert.equal(await page.evaluate(() => localStorage.getItem("rh-theme")), "system");
  await page.emulateMedia({ colorScheme: "light" });
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForFunction(() => document.documentElement.getAttribute("data-theme") === "dark");
  // The taskbar button stays a quick toggle: it always writes an explicit
  // choice, so pressing it leaves "system" behind.
  await page.keyboard.press("Escape");
  await page.waitForSelector("#settings-sheet", { state: "detached" });
  await page.click("#t-theme");
  assert.equal(await page.evaluate(() => localStorage.getItem("rh-theme")), "light", "the taskbar toggle leaves system behind");
  await page.emulateMedia({ colorScheme: null });
  await page.click("#t-settings");
  await page.waitForSelector("#settings-sheet");
  await page.click('[data-settings-section="asking"]');
  assert.equal(await page.locator("#settings-pane-title").innerText(), "Quick questions");
  // The section is the product wearing its own clothes: full-width replicas of
  // the real surfaces, assembled from the real .ask-input/.ask-actions parts.
  const pillTexts = (set) => page.locator(`[data-asking-surface][data-set="${set}"] [data-preset-button]`)
    .evaluateAll((buttons) => buttons.map((button) => button.firstChild.nodeValue));
  const defaultPillTexts = ["Explain ", "ELI5 ", "Go deeper "];
  assert.deepEqual(await pillTexts("selection"), defaultPillTexts,
    "the selection replica renders three label pills, each in one text node");
  assert.deepEqual(await pillTexts("followup"), defaultPillTexts,
    "the follow-up replica has the same three slots even while its linked surface is collapsed");
  assert.equal(await page.locator(".asking-editor.open").count(), 0, "no editor is open until a pill is clicked");
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-add]').innerText(), "Add question",
    "an absent optional slot exposes one verb-first Add affordance");
  assert.deepEqual(await page.locator("[data-reaction-prompt] .asking-reaction-glyph").allInnerTexts(), ["👍", "👎"],
    "reaction glyphs are the two fixed row labels");
  assert.equal(await page.locator("[data-reaction-prompt] textarea").count(), 2,
    "each reaction row exposes one multiline instruction field");
  assert.equal(await page.locator("[data-reaction-prompt] input").count(), 0,
    "reaction labels have no editable or emoji-specific field");
  const fidelity = await page.evaluate(() => {
    const mock = document.querySelector('[data-asking-surface][data-set="selection"] .asking-mock');
    const row = mock.querySelector(".ask-actions");
    const rowStyle = getComputedStyle(row);
    return {
      width: Math.round(mock.getBoundingClientRect().width),
      sectionWidth: Math.round(document.querySelector(".asking-settings").getBoundingClientRect().width),
      justify: rowStyle.justifyContent,
      rowPadding: rowStyle.padding,
      radius: getComputedStyle(mock).borderRadius,
      glass: getComputedStyle(mock).backdropFilter,
      shadow: getComputedStyle(mock).boxShadow,
      linkRole: document.querySelector("[data-asking-link]").getAttribute("role"),
      linkChecked: document.querySelector("[data-asking-link]").checked,
      followupVisible: getComputedStyle(document.querySelector("[data-asking-reveal]")).visibility,
    };
  });
  assert.equal(fidelity.width, fidelity.sectionWidth, "the replica runs the full section width");
  assert.equal(fidelity.justify, "space-between", "pill slack is handed out exactly like the real ask row");
  assert.equal(fidelity.rowPadding, "5px", "the replica row keeps the real ask row's padding");
  assert.equal(fidelity.radius, "12px", "the selection replica wears the popover's radius");
  assert.match(fidelity.glass, /blur/, "the selection replica wears the popover's glass");
  assert.equal(fidelity.shadow, "none", "the replica keeps the popover's skin but not its elevation — nothing floats here");
  assert.equal(fidelity.linkRole, "switch", "the link control is the product's own switch, not a bare checkbox");
  assert.equal(fidelity.linkChecked, true, "fresh Quick questions settings start linked");
  assert.equal(fidelity.followupVisible, "hidden", "the linked default collapses the duplicate follow-up surface");

  // The optional slot is created in place, edits through the same two fields,
  // and removal returns to Add instead of making a restore chip.
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-add]');
  await page.waitForSelector('[data-asking-surface][data-set="selection"] .asking-editor.open');
  assert.equal(await page.evaluate(() => document.activeElement.id), "asking-selection-custom-label");
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] .asking-editor-fields > input').count(), 1,
    "the custom editor has Label and Instruction only");
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-reset]').count(), 0,
    "an optional slot has no imaginary built-in default");
  await page.fill("#asking-selection-custom-label", "Counterpoint");
  await page.fill("#asking-selection-custom-instruction", "Challenge this claim.");
  assert.deepEqual(await pillTexts("selection"), [...defaultPillTexts, "Counterpoint "],
    "the custom question becomes the positional fourth pill");
  assert.deepEqual(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-button] kbd').allTextContents(),
    ["1", "2", "3", "4"], "four position hints remain truthful");
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem("rh-ask-presets-v1")).selection.custom), {
    label: "Counterpoint", instruction: "Challenge this claim.", removed: false,
  });
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-remove]');
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-add]').isVisible(), true,
    "removing custom brings Add question back");
  assert.equal(await page.locator('[data-preset-restore="custom"]').count(), 0,
    "a removed custom slot never becomes a restore chip");
  assert.equal(await page.evaluate(() => Object.hasOwn(
    JSON.parse(localStorage.getItem("rh-ask-presets-v1")).selection, "custom")), false,
  "custom removal persists as an absent slot");

  const upInstruction = page.locator('[data-reaction-prompt="up"] [data-reaction-instruction]');
  await upInstruction.fill("Keep the concrete opening.");
  assert.equal(await page.locator('[data-reaction-prompt="up"] [data-reaction-reset]').isVisible(), true,
    "a reaction reset appears only after its instruction changes");
  assert.equal(JSON.parse(await page.evaluate(() => localStorage.getItem("rh-reaction-prompts-v1"))).up.instruction,
    "Keep the concrete opening.");
  await page.click('[data-reaction-prompt="up"] [data-reaction-reset]');
  assert.equal(await upInstruction.inputValue(), "This landed well — use a similar approach.");
  assert.equal(await page.locator('[data-reaction-prompt="up"] [data-reaction-reset]').isVisible(), false);

  // Click-to-edit: the pill expands its editor in place and hands over focus.
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-button="explain"]');
  await page.waitForSelector('[data-asking-surface][data-set="selection"] .asking-editor.open');
  assert.equal(await page.evaluate(() => document.activeElement.id), "asking-selection-explain-label",
    "opening an editor moves focus into the label field");
  assert.equal(await page.inputValue("#asking-selection-explain-label"), "Explain");
  assert.equal(await page.inputValue("#asking-selection-explain-instruction"), "Explain this further.",
    "default instructions stay minimal — the preset names the move, nothing more");
  assert.equal(await page.getAttribute('[data-asking-surface][data-set="selection"] [data-preset-button="explain"]', "aria-expanded"), "true");
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-reset]').isVisible(), false,
    "Reset appears only once the slot differs from its default");
  await page.fill("#asking-selection-explain-label", "Clarify");
  await page.fill("#asking-selection-explain-instruction", "Lead with the key distinction.");
  assert.deepEqual(await pillTexts("selection"), ["Clarify ", "ELI5 ", "Go deeper "],
    "the pill is a live preview — a label edit lands on it as it is typed");
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-reset]').isVisible(), true);
  assert.deepEqual(await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem("rh-ask-presets-v1"));
    return { version: saved.version, linked: saved.linked, selection: saved.selection.explain, followup: saved.followup.explain };
  }), {
    version: 1,
    linked: true,
    selection: { label: "Clarify", instruction: "Lead with the key distinction.", removed: false },
    followup: { label: "Explain", instruction: "Explain this further.", removed: false },
  }, "label, instruction, and the linked default persist in the versioned preference key");

  // Unlink before editing the independent follow-up set. One editor stays open
  // at a time, and Escape gives back one level before the sheet.
  await page.uncheck("input[data-asking-link]");
  await page.waitForFunction(() => getComputedStyle(document.querySelector("[data-asking-reveal]")).visibility === "visible");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("rh-ask-presets-v1")).linked), false,
    "only an explicit switch-off unlinks follow-up presets");
  await page.click('[data-asking-surface][data-set="followup"] [data-preset-button="explain"]');
  await page.waitForSelector('[data-asking-surface][data-set="followup"] .asking-editor.open');
  assert.equal(await page.locator(".asking-editor.open").count(), 1, "opening a second editor closes the first");
  await page.fill("#asking-followup-explain-label", "Recap");
  assert.deepEqual(await pillTexts("followup"), ["Recap ", "ELI5 ", "Go deeper "]);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".asking-editor.open").count(), 0);
  assert.equal(await page.locator("#settings-sheet").count(), 1, "Escape collapses the editor; the sheet stays");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.presetButton), "explain",
    "Escape hands focus back to the pill it came from");

  // The link toggle folds the two sets into one without destroying either: the
  // follow-up surface disappears instead of repeating the row it now shares.
  await page.check("input[data-asking-link]");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("rh-ask-presets-v1")).linked), true,
    "the link lives in the same versioned preference key");
  await page.waitForFunction(() => getComputedStyle(document.querySelector("[data-asking-reveal]")).visibility === "hidden");
  assert.equal(await page.locator('[data-asking-surface][data-set="followup"] [data-preset-button="explain"]').isVisible(), false,
    "one set everywhere: the follow-up surface folds away rather than mirroring");
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-button="explain"]');
  await page.fill("#asking-selection-explain-label", "Compare");
  await page.uncheck("input[data-asking-link]");
  assert.equal(await page.locator(".asking-editor.open").count(), 0, "a click outside the editor collapses it");
  await page.waitForFunction(() => getComputedStyle(document.querySelector("[data-asking-reveal]")).visibility === "visible");
  assert.deepEqual(await pillTexts("followup"), ["Recap ", "ELI5 ", "Go deeper "],
    "unticking brings the follow-up set back exactly as it looked before the tick");

  // Per-slot reset, from inside the open editor.
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-button="explain"]');
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-reset]');
  assert.equal(await page.inputValue("#asking-selection-explain-label"), "Explain", "Reset restores only that slot to its minimal default");
  assert.deepEqual(await pillTexts("selection"), defaultPillTexts);
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-reset]').isVisible(), false);
  await page.keyboard.press("Escape");

  // Remove and restore: Remove takes the pill off the row, hints renumber so
  // every number stays truthful, and a ghost chip below waits to bring it back.
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-button="eli5"]');
  await page.waitForSelector('[data-asking-surface][data-set="selection"] .asking-editor.open');
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-remove]');
  assert.deepEqual(await pillTexts("selection"), ["Explain ", "Go deeper "], "Remove takes the pill off the row");
  assert.deepEqual(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-button] kbd').allTextContents(), ["1", "2"],
    "the remaining number hints close ranks");
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem("rh-ask-presets-v1")).selection.eli5.removed), true,
    "removal is a flag on the same slot — the words survive for old branches and restore");
  assert.equal(await page.evaluate(() => document.activeElement.dataset.presetRestore), "eli5",
    "focus lands on the way back in");
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-preset-restore="eli5"]').innerText(), "ELI5",
    "the removed chip keeps the preset label");
  await page.click('[data-asking-surface][data-set="selection"] [data-preset-restore="eli5"]');
  assert.deepEqual(await pillTexts("selection"), defaultPillTexts, "the ghost chip restores the pill in place");
  assert.equal(await page.locator('[data-asking-surface][data-set="selection"] [data-asking-removed]').isVisible(), false,
    "the removed row disappears when all three supported slots are restored");
  assert.equal(await page.locator("#settings-sheet").evaluate((sheet) => Math.round(sheet.getBoundingClientRect().height)), Math.round(sheetStandard.height),
    "Quick questions renders inside the shared fixed sheet silhouette");
  await page.click('[data-settings-section="model"]');
  assert.equal(await page.locator("#settings-pane-title").innerText(), "Model");
  await page.waitForSelector("#settings-panel");

  const gearOffset = await page.evaluate(() => {
    const button = document.getElementById("t-settings");
    const glyph = button.querySelector("svg");
    const box = glyph.getBBox();
    const ctm = glyph.getScreenCTM();
    const cx = ctm.a * (box.x + box.width / 2) + ctm.c * (box.y + box.height / 2) + ctm.e;
    const cy = ctm.b * (box.x + box.width / 2) + ctm.d * (box.y + box.height / 2) + ctm.f;
    const rect = button.getBoundingClientRect();
    return { dx: cx - (rect.left + rect.width / 2), dy: cy - (rect.top + rect.height / 2) };
  });
  assert(Math.abs(gearOffset.dx) < 0.25 && Math.abs(gearOffset.dy) < 0.25,
    `settings gear glyph should be optically centered in its button, off by ${gearOffset.dx.toFixed(2)},${gearOffset.dy.toFixed(2)}px`);
  await page.waitForSelector('.bridge-surface[data-state="ready"] #bridge-model');
  assert.equal(await page.locator("#bridge-model").count(), 1, "settings should expose one model picker");
  assert.equal(await page.locator("#bridge-model").getAttribute("aria-labelledby"), "bridge-model-label");
  assert.equal(await page.locator(".reasoning-choice").getAttribute("aria-labelledby"), "reasoning-label");
  await page.click("#bridge-model");
  await page.waitForSelector("#bridge-model-listbox");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("#bridge-model-listbox").count(), 0, "first Escape should close only the nested model combobox");
  assert.equal(await page.locator("#settings-sheet").count(), 1, "settings should remain open after its child closes");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#settings-sheet", { state: "detached" });
  assert.equal(await page.locator("#settings-sheet").count(), 0, "Escape must remove the settings sheet from the DOM");
  assert.equal(await page.getAttribute("#t-settings", "aria-expanded"), "false");
  assert.equal(await page.getAttribute("#t-settings", "aria-controls"), null, "a closed sheet must not be referenced by the gear");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "t-settings", "closing settings should restore focus to its trigger");
  // Esc, the ×, and the scrim all close, and all three hand the gear back.
  await page.click("#t-settings");
  await page.waitForSelector("#settings-sheet");
  assert.equal(await page.getAttribute("#t-settings", "aria-controls"), "settings-sheet", "the gear should point at the live sheet");
  await page.click("[data-settings-close]");
  await page.waitForSelector("#settings-sheet", { state: "detached" });
  await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "t-settings", "the close button should restore settings focus");
  await page.click("#t-settings");
  await page.waitForSelector("#settings-sheet");
  await page.mouse.click(4, 300);
  await page.waitForSelector("#settings-sheet", { state: "detached" });
  await page.waitForTimeout(30);
  assert.equal(await page.evaluate(() => document.activeElement?.id), "t-settings", "outside-pointer close should restore settings focus");
  await page.click("#t-settings");
  await page.waitForSelector("#settings-sheet");
  await page.click('[data-settings-section="model"]');
  await page.keyboard.press("Escape");
  await page.waitForSelector("#settings-sheet", { state: "detached" });

  const smokeCode = "console.log('math branch');";
  const markdown = [
    "# Web Smoke",
    "",
    "Euler identity $e^{i\\pi}+1=0$ ties exponentials to geometry.",
    "",
    "```js",
    smokeCode,
    "```",
    "",
    "```show",
    "<style>.flow{display:grid;gap:8px}.box{border:1px solid var(--border);padding:8px;border-radius:6px}</style>",
    "<div class='flow'><div class='box'>Select</div><div class='box' style='background:var(--hl)'>Ask</div></div>",
    "```",
    ...Array.from({ length: 12 }, (_, index) => [
      "",
      `## Reading position ${index + 1}`,
      "A deliberately long section keeps both reading surfaces scrollable so mode transitions can preserve the same semantic location.",
    ].join("\n")),
  ].join("\n");

  await createDocument(page, markdown);
  await page.waitForSelector(".card .katex");
  await page.waitForSelector(".card .hljs");
  await page.waitForSelector(".card .viz-show");
  await assertCodeCopy(page, { scope: ".card.root .doc-content", rawCode: smokeCode, label: "web Canvas" });

  const rootDrawer = page.locator(".card.root .nc-handle");
  const rootDrawerId = await rootDrawer.getAttribute("aria-controls");
  assert.equal(await rootDrawer.getAttribute("aria-expanded"), "false", "card drawer handle should expose its closed disclosure state");
  assert(rootDrawerId, "card drawer handle should reference its input region");
  assert.equal(await page.locator(`#${rootDrawerId}`).count(), 1, "card drawer aria-controls should resolve to the input region");
  const canvasModeBeforeDrawer = await page.locator("body").getAttribute("class");
  await rootDrawer.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.matches(".card.root .nc-inner textarea"));
  assert.equal(await rootDrawer.getAttribute("aria-expanded"), "true", "opening a card drawer should expand its disclosure state");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => document.activeElement?.matches(".card.root .nc-handle"));
  assert.equal(await rootDrawer.getAttribute("aria-expanded"), "false", "Escape should close the card drawer disclosure");
  assert.equal(await page.locator("body").getAttribute("class"), canvasModeBeforeDrawer, "drawer Escape should not change the canvas mode class");
  await rootDrawer.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.matches(".card.root .nc-inner textarea"));
  await page.evaluate(() => document.querySelector(".card.root").matches = () => false);
  await page.focus("#t-theme");
  await page.waitForFunction(() => !document.querySelector(".card.root .card-composer").classList.contains("open"));
  await page.evaluate(() => delete document.querySelector(".card.root").matches);
  assert.equal(await rootDrawer.getAttribute("aria-expanded"), "false", "empty-draft blur should close an unhovered card drawer");

  await rootDrawer.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.matches(".card.root .nc-inner textarea"));
  await page.keyboard.type("Create a card follow-up child");
  await page.keyboard.press("Control+Enter");
  await waitForCanvasText(page, "Card drawer keyboard submission created this follow-up child");
  assert.equal(await rootDrawer.getAttribute("aria-expanded"), "false", "submitting a card follow-up should close its drawer");
  assert.equal(providerCalls, 1, "card Cmd/Ctrl+Enter should use the follow-up request path once");

  const childCard = page.locator(".card:not(.root)", { hasText: "Card drawer keyboard submission" }).first();
  const cardControls = await childCard.locator(".card-head .card-btn").evaluateAll((buttons) => buttons.map((button) => ({
    type: button.getAttribute("type"),
    name: button.getAttribute("aria-label") || button.textContent.trim(),
  })));
  assert.deepEqual(cardControls, [
    { type: "button", name: "Collapse card" },
    { type: "button", name: "Expand document" },
    { type: "button", name: "Card menu" },
  ], "card headers should keep only collapse, document, and menu controls, with the menu at the outer edge");
  await childCard.locator('.card-btn[aria-label="Collapse card"]').click();
  assert.equal(await childCard.evaluate((card) => card.classList.contains("collapsed")), true, "the branch fixture should collapse");
  assert.equal(await childCard.locator(".card-font-btn").count(), 0, "a collapsed card header must not expose font controls");
  await childCard.locator('.card-btn[aria-label="Expand card"]').click();
  const childPosition = await childCard.evaluate((card) => ({ left: card.style.left, top: card.style.top }));
  const collapseBox = await childCard.locator('.card-btn[aria-label="Collapse card"]').boundingBox();
  await page.mouse.move(collapseBox.x + collapseBox.width / 2, collapseBox.y + collapseBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(collapseBox.x + 50, collapseBox.y + 40);
  await page.mouse.up();
  assert.deepEqual(await childCard.evaluate((card) => ({ left: card.style.left, top: card.style.top })), childPosition, "card controls should remain excluded from card dragging");
  /* Per-card text size lives in the card ⋯ menu — the palette holds navigation
     and actions, never settings. */
  await page.keyboard.press("Control+K");
  await page.fill("#pal-text", "Zoom to fit");
  await page.press("#pal-text", "Enter");
  await page.waitForSelector("#palette[hidden]", { state: "attached" });
  await page.locator(".card.root .card-more").click();
  await page.locator("#cardmenu").locator("#cm-textup").click();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator(".card").evaluateAll((cards) => cards.map((card) => ({
    root: card.classList.contains("root"), fontSize: parseFloat(getComputedStyle(card.querySelector(".doc-content")).fontSize),
  }))), [{ root: true, fontSize: 15 }, { root: false, fontSize: 14 }],
  "the card menu should update only that card's document");
  assert.equal(await page.evaluate(() => Number(localStorage.getItem("rh-reading-scale") ?? 1)), 1, "per-card text size must not move the reader's global preference");
  assert.deepEqual((await page.evaluate(() => window.__rabbitholeTest.exportPortable())).hole.nodes.map((node) => node.font_scale), [1.1, 1],
    "the card menu should rewrite only that node's font_scale");
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".card:not(.root)");
  assert.deepEqual(await page.locator(".card .doc-content").evaluateAll((docs) => docs.map((doc) => parseFloat(getComputedStyle(doc).fontSize))), [15, 14],
    "the current node's saved font_scale should apply when the Rabbithole reloads");

  /* The global reading size composes with each card's own scale instead of
     replacing it — effective = base x global x font_scale — and it belongs to
     the reader, so it never enters the document, the wire, or an export. */
  await page.click("#t-settings");
  await page.waitForSelector("#settings-sheet");
  assert.deepEqual(await page.locator(".settings-sheet-identity span").allTextContents(), ["Rabbithole", "Web"],
    "an open hole must not relabel the host the sheet already belongs to");
  await page.click('[data-reading-step="1"]');
  await page.click('[data-reading-step="1"]');
  assert.equal(await page.locator("[data-reading-value]").innerText(), "120%");
  assert.deepEqual(await page.locator(".card .doc-content").evaluateAll((docs) => docs.map((doc) => parseFloat(getComputedStyle(doc).fontSize))), [18, 17],
    "a global 120% must compose live with the root card's own 110% (14 x 1.2 x 1.1 = 18, 14 x 1.2 x 1 = 17)");
  assert.deepEqual((await page.evaluate(() => window.__rabbitholeTest.exportPortable())).hole.nodes.map((node) => node.font_scale), [1.1, 1],
    "the reader's global size must stay out of the document and its export");
  assert.equal(await page.evaluate(() => localStorage.getItem("rh-reading-scale")), "1.2");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#settings-sheet", { state: "detached" });
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForSelector(".card:not(.root)");
  assert.deepEqual(await page.locator(".card .doc-content").evaluateAll((docs) => docs.map((doc) => parseFloat(getComputedStyle(doc).fontSize))), [18, 17],
    "the global reading size should survive a reload");
  await page.click("#t-settings");
  await page.waitForSelector("#settings-sheet");
  await page.click("[data-reading-reset]");
  assert.equal(await page.locator("[data-reading-value]").innerText(), "100%");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#settings-sheet", { state: "detached" });

  await page.locator(".card.root .card-more").click();
  await page.locator("#cardmenu").locator("#cm-textreset").click();
  await page.keyboard.press("Escape");
  assert.deepEqual(await page.locator(".card .doc-content").evaluateAll((docs) => docs.map((doc) => parseFloat(getComputedStyle(doc).fontSize))), [14, 14],
    "the card menu percentage should reset only that card to 100%");
  await deleteCardBranch(page, childCard);
  await childCard.waitFor({ state: "detached" });
  await page.waitForSelector("#branch-undo.visible");
  assert.match(await page.locator("#branch-undo").innerText(), /Branch removed\s+Undo/, "removing a branch should immediately offer one undo action");

  const canvasReadingPosition = await page.evaluate(() => {
    const scroller = document.querySelector(".card.root .card-body");
    scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) * 0.4;
    const top = scroller.getBoundingClientRect().top;
    const blocks = Array.from(scroller.querySelector(".doc-content").children);
    const block = blocks.findIndex((item) => item.getBoundingClientRect().bottom > top);
    const rect = blocks[block].getBoundingClientRect();
    return { block, offset: (top - rect.top) / rect.height };
  });
  await page.evaluate(() => document.querySelector(".card.current [aria-label=\'Expand document\']").click());
  await page.waitForFunction(() => !document.body.classList.contains("mode-flight"));
  await page.waitForSelector("body:not(.mode-canvas)");
  assert.deepEqual(await page.evaluate(() => {
    const restore = document.getElementById("reader-restore");
    const home = document.querySelector("#breadcrumb .crumb-canvas");
    return {
      restoreName: restore.getAttribute("aria-label"),
      restoreShown: getComputedStyle(restore).display !== "none",
      homeRole: home.getAttribute("role"),
      homeText: home.textContent.trim(),
    };
  }), { restoreName: "Back to canvas", restoreShown: true, homeRole: "link", homeText: "Canvas" },
  "the reader should expose the mirrored restore control and lead its trail with the canvas");
  const readerReadingPosition = await page.locator("#reader-main").evaluate((scroller) => {
    const top = scroller.getBoundingClientRect().top;
    const blocks = Array.from(scroller.querySelector(".doc-content").children);
    const block = blocks.findIndex((item) => item.getBoundingClientRect().bottom > top);
    const rect = blocks[block].getBoundingClientRect();
    return { block, offset: (top - rect.top) / rect.height };
  });
  assert.equal(readerReadingPosition.block, canvasReadingPosition.block, "canvas-to-reader should preserve the visible content block");
  assert(Math.abs(readerReadingPosition.offset - canvasReadingPosition.offset) < 0.2, `canvas-to-reader should preserve the position within the visible block: ${JSON.stringify({ canvasReadingPosition, readerReadingPosition })}`);
  await assertCodeCopy(page, { scope: "#reader-main .doc-content", rawCode: smokeCode, hover: false, label: "web Reader" });
  await page.focus("#r-textup");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "reader-restore", "reader tools should tab straight into the session cluster, Back to canvas first");
  const readerFocusRing = await page.evaluate(() => getComputedStyle(document.getElementById("reader-restore")).outlineStyle);
  assert.notEqual(readerFocusRing, "none", "keyboard focus should show the taskbar focus-visible ring");
  const readerReturnPosition = await page.locator("#reader-main").evaluate((scroller) => {
    scroller.scrollTop = (scroller.scrollHeight - scroller.clientHeight) * 0.35;
    const top = scroller.getBoundingClientRect().top;
    const blocks = Array.from(scroller.querySelector(".doc-content").children);
    const block = blocks.findIndex((item) => item.getBoundingClientRect().bottom > top);
    const rect = blocks[block].getBoundingClientRect();
    return { block, offset: (top - rect.top) / rect.height };
  });
  await page.focus("#reader-restore");
  await page.keyboard.press("Enter");
  await page.waitForSelector("body.mode-canvas");
  assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Expand document",
    "keyboard restore should hand focus to the mirrored expand control on the current card");
  await page.waitForTimeout(50);
  const canvasReturnPosition = await page.locator(".card.root .card-body").evaluate((scroller) => {
    const top = scroller.getBoundingClientRect().top;
    const blocks = Array.from(scroller.querySelector(".doc-content").children);
    const block = blocks.findIndex((item) => item.getBoundingClientRect().bottom > top);
    const rect = blocks[block].getBoundingClientRect();
    return { block, offset: (top - rect.top) / rect.height };
  });
  assert.equal(canvasReturnPosition.block, readerReturnPosition.block, "reader-to-canvas should preserve the visible content block");
  assert(Math.abs(canvasReturnPosition.offset - readerReturnPosition.offset) < 0.2, `reader-to-canvas should preserve the position within the visible block: ${JSON.stringify({ readerReturnPosition, canvasReturnPosition })}`);
  await assertCodeCopy(page, { scope: ".card.root .doc-content", rawCode: smokeCode, hover: false, label: "web Canvas after Reader" });
  // Quick Look: Space expands the current card, Escape collapses it back.
  await page.evaluate(() => document.activeElement?.blur());
  await page.keyboard.press("Space");
  await page.waitForSelector("body:not(.mode-canvas)");
  await page.keyboard.press("Escape");
  await page.waitForSelector("body.mode-canvas");

  await page.focus("#t-share");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#sharemenu.visible");
  await page.waitForFunction(() => document.activeElement?.id === "sm-trail");
  await page.waitForTimeout(130);
  const shareStandard = await page.evaluate(() => {
    const menu = document.getElementById("sharemenu");
    const anchor = document.getElementById("t-share").getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const styles = getComputedStyle(menu);
    const rootStyles = getComputedStyle(document.documentElement);
    const itemStyles = getComputedStyle(menu.querySelector(".sm-item"));
    return {
      surface: {
        background: styles.backgroundColor,
        border: styles.border,
        radius: styles.borderRadius,
        shadow: styles.boxShadow,
        backdrop: styles.backdropFilter,
      },
      rightAlignment: Math.abs(menuRect.right - anchor.right),
      triggerGap: menuRect.top - anchor.bottom,
      tokenGap: parseFloat(rootStyles.getPropertyValue("--surface-gap")),
      shellPadding: styles.padding,
      itemPaddingTop: itemStyles.paddingTop,
      itemPaddingBottom: itemStyles.paddingBottom,
      expanded: document.getElementById("t-share").getAttribute("aria-expanded"),
      menuItems: menu.querySelectorAll('[role="menuitem"]').length,
    };
  });
  assert.equal(shareStandard.surface.radius, "12px", "anchored surfaces share the popover radius token");
  assert.match(shareStandard.surface.backdrop, /blur\(16px\)/, "anchored surfaces share the popover blur token");
  assert.match(shareStandard.surface.border, /^1px solid/, "anchored surfaces share the popover border token");
  assert.notEqual(shareStandard.surface.shadow, "none", "anchored surfaces carry the popover shadow");
  assert(shareStandard.rightAlignment < 1, `Share should anchor to its trigger, off by ${shareStandard.rightAlignment.toFixed(2)}px`);
  assert(Math.abs(shareStandard.triggerGap - shareStandard.tokenGap) < 1, `Share should use the token gap from its trigger, got ${shareStandard.triggerGap.toFixed(2)}px`);
  assert.equal(shareStandard.shellPadding, "6px");
  assert.equal(shareStandard.itemPaddingTop, "8px");
  assert.equal(shareStandard.itemPaddingBottom, "8px");
  assert.equal(shareStandard.expanded, "true");
  assert.equal(shareStandard.menuItems, 4);
  assert.deepEqual(await page.locator('#sharemenu [role="menuitem"]').evaluateAll((items) => items.map((item) => item.tabIndex)), [0, -1, -1, -1], "Share should expose one item in the Tab sequence");
  await page.keyboard.press("ArrowUp");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "sm-portable", "ArrowUp should wrap to the last visible Share item");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "sm-trail", "ArrowDown should wrap to the first visible Share item");
  await page.keyboard.press("End");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "sm-portable");
  await page.keyboard.press("Home");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "sm-trail");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForSelector("#sharemenu:not(.visible)", { state: "attached" });
  await page.waitForFunction(() => document.activeElement?.id === "t-share").catch(() => {
    assert.fail("Enter should activate the focused Share item and restore its trigger");
  });
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "sm-trail");
  await page.keyboard.press("Tab");
  await page.waitForSelector("#sharemenu:not(.visible)", { state: "attached" });
  assert.equal(await page.locator("#sharemenu:focus-within").count(), 0, "Tab should close Share and continue outside the menu");
  await page.focus("#t-share");
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.activeElement?.id === "sm-trail");
  await page.keyboard.press("Escape");
  await page.waitForSelector("#sharemenu:not(.visible)", { state: "attached" });
  assert.equal(await page.getAttribute("#t-share", "aria-expanded"), "false");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "t-share", "closing Share should restore focus to its trigger");

  const frozenHtml = await page.evaluate(() => window.__rabbitholeTest.exportSnapshot());
  assert(frozenHtml.includes("#taskbar"), "web-exported snapshots should embed durable canvas styling");
  assert(frozenHtml.includes(".katex"), "web-exported snapshots should embed self-contained KaTeX styling");
  assert(!frozenHtml.includes(".web-rail"), "web-exported snapshots must exclude web-only rail styling");
  const frozenPage = await context.newPage();
  await frozenPage.setContent(frozenHtml, { waitUntil: "load" });
  await assertCodeCopy(frozenPage, { scope: ".card.root .doc-content", rawCode: smokeCode, hover: false, label: "web frozen snapshot" });
  const frozenStyles = await frozenPage.evaluate(() => ({
    surfaceGap: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--surface-gap")),
    toolbarPosition: getComputedStyle(document.getElementById("taskbar")).position,
  }));
  assert(frozenStyles.surfaceGap > 0, "web-exported snapshots should preserve positive shared surface spacing");
  assert.equal(frozenStyles.toolbarPosition, "fixed", "web-exported snapshots should apply structural toolbar styling");
  await frozenPage.focus("#t-share");
  await frozenPage.keyboard.press("Enter");
  await frozenPage.waitForSelector("#sharemenu.visible");
  await frozenPage.waitForFunction(() => document.activeElement?.id === "sm-trail");
  assert.deepEqual(await frozenPage.locator('#sharemenu [role="menuitem"]:visible').evaluateAll((items) => items.map((item) => item.id)), ["sm-trail", "sm-doc"], "Frozen Share should suppress export and portable export");
  assert.deepEqual(await frozenPage.locator('#sharemenu [role="menuitem"]').evaluateAll((items) => items.map((item) => ({ id: item.id, tabIndex: item.tabIndex, visible: item.style.display !== "none" }))), [
    { id: "sm-trail", tabIndex: 0, visible: true },
    { id: "sm-doc", tabIndex: -1, visible: true },
    { id: "sm-export", tabIndex: -1, visible: false },
    { id: "sm-portable", tabIndex: -1, visible: false },
  ], "Frozen roving tabindex should cover exactly the remaining items");
  await frozenPage.keyboard.press("ArrowDown");
  assert.equal(await frozenPage.evaluate(() => document.activeElement?.id), "sm-doc");
  await frozenPage.keyboard.press("ArrowDown");
  assert.equal(await frozenPage.evaluate(() => document.activeElement?.id), "sm-trail", "Frozen ArrowDown should wrap across only visible items");
  await frozenPage.keyboard.press("ArrowUp");
  assert.equal(await frozenPage.evaluate(() => document.activeElement?.id), "sm-doc", "Frozen ArrowUp should wrap across only visible items");
  await frozenPage.keyboard.press("Escape");
  assert.equal(await frozenPage.evaluate(() => document.activeElement?.id), "t-share", "Frozen Share Escape should restore its trigger");
  await frozenPage.close();

  const frozenPayloadMatch = frozenHtml.match(/<script type="application\/vnd\.rabbithole\+json" id="rabbithole-portable">([\s\S]*?)<\/script>/);
  assert.equal(extractSnapshotPayload(frozenHtml), frozenPayloadMatch[1], "second real snapshot payload extraction should match the shipped extractor");
  await page.evaluate(() => {
    window.__askRangeRect = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = function() {
      return new DOMRect(-24, innerHeight - 24, 100, 20);
    };
  });
  const edgeSelection = await selectVisibleText(page, {
    text: "Euler identity",
    anchorMovesWithCanvas: false,
  });
  assert.equal(await page.evaluate(() => document.activeElement?.id), "ask-text", "opening the selection bar must focus its input for immediate typing");
  const askEdge = await page.evaluate(() => {
    const anchor = window.getSelection().getRangeAt(0).getBoundingClientRect();
    const bar = document.getElementById("ask").getBoundingClientRect();
    const styles = getComputedStyle(document.documentElement);
    return { placement: document.getElementById("ask").dataset.placement, gap: anchor.top - bar.bottom,
      tokenGap: parseFloat(styles.getPropertyValue("--surface-gap")), left: bar.left,
      edge: parseFloat(styles.getPropertyValue("--surface-edge")), right: bar.right, width: innerWidth };
  });
  assert.equal(askEdge.placement, "top-start", "a virtual selection anchor should flip above at the viewport bottom");
  assert(Math.abs(askEdge.gap - askEdge.tokenGap) < 1, `a flipped virtual selection anchor should preserve the token gap, got ${askEdge.gap.toFixed(2)}px vs ${askEdge.tokenGap.toFixed(2)}px`);
  assert(askEdge.left >= askEdge.edge - 1 && askEdge.right <= askEdge.width - askEdge.edge + 1, "the selection bar should clamp inside token viewport edges");
  await page.evaluate(() => {
    Range.prototype.getBoundingClientRect = window.__askRangeRect;
    delete window.__askRangeRect;
  });
  await page.keyboard.press("Escape");
  await page.waitForSelector("#ask:not(.visible)", { state: "attached" });
  await page.waitForFunction(() => document.activeElement?.matches(".card.root"));
  assert.equal(await page.evaluate(() => window.getSelection().toString()), "Euler identity", "selection-bar Escape should preserve the live text selection");
  assert.equal(await page.evaluate(() => getComputedStyle(document.activeElement).outlineStyle), "none",
    "selection-bar Escape should keep the focused card free of a focus ring");
  assert.equal(await page.evaluate(() => document.body.classList.contains("mode-canvas")), true, "selection-bar Escape must stay inside the selection bar");
  await panCanvasBy(page, { x: -edgeSelection.pan.x, y: -edgeSelection.pan.y });

  await selectText(page, "Euler identity");
  await page.waitForSelector("#ask.visible");
  await page.waitForFunction(() => document.activeElement?.id === "ask-text", null, { timeout: 5000 })
    .catch(() => { throw new Error("the selection bar must focus its input on open"); });
  await page.keyboard.type("Why does this matter?");
  await page.keyboard.press("Control+Enter");
  await page.evaluate(() => document.querySelector(".card.current [aria-label=\'Expand document\']").click());
  // No flight wait here: the .pending state is transient and the tile must be
  // caught before the mock provider finishes streaming.
  await page.waitForSelector('.side-item.pending[role="link"]');
  const pendingSidebarContract = await page.locator('.side-item.pending[role="link"]').evaluate((tile) => {
    tile.__s9Identity = "pending-stream-tile";
    return { id: tile.dataset.child, tabIndex: tile.tabIndex, name: tile.getAttribute("aria-label") };
  });
  assert.equal(pendingSidebarContract.tabIndex, 0, "pending margin notes should be tabbable links");
  assert.match(pendingSidebarContract.name, /^Open branch: .+, pending$/, "pending margin notes should name the branch and pending state");
  const pendingAlignment = await page.evaluate((id) => {
    const tile = document.querySelector(`#margin-notes .side-item[data-child="${id}"]`);
    const mark = document.querySelector(`#reader-main mark[data-child="${id}"]`);
    const rail = document.getElementById("reader-rail").getBoundingClientRect();
    const card = tile.getBoundingClientRect();
    return { tileLeft: card.left, tileRight: card.right, railLeft: rail.left, railRight: rail.right, hasMark: !!mark };
  }, pendingSidebarContract.id);
  assert(pendingAlignment.hasMark && pendingAlignment.tileLeft >= pendingAlignment.railLeft && pendingAlignment.tileRight <= pendingAlignment.railRight,
    `anchored branches must retain their inline mark while their card stays in the persistent rail (${JSON.stringify(pendingAlignment)})`);
  const streamedSidebarTile = page.locator(`.side-item[data-child="${pendingSidebarContract.id}"][role="link"]`);
  await page.waitForFunction((id) => !document.querySelector(`.side-item[data-child="${id}"]`)?.classList.contains("pending"), pendingSidebarContract.id);
  assert.equal(await streamedSidebarTile.evaluate((tile) => tile.__s9Identity),
    "pending-stream-tile", "stream updates should patch the pending sidebar tile without replacing it");
  assert.equal(await page.locator('.side-item[role="link"] .si-live').count(), 0, "settling a streamed sidebar branch should remove its one live pane");
  assert.equal(providerCalls, 2);

  const sidebarTile = streamedSidebarTile;
  assert.deepEqual(await sidebarTile.evaluate((tile) => ({ role: tile.getAttribute("role"), tabIndex: tile.tabIndex, name: tile.getAttribute("aria-label") })),
    { role: "link", tabIndex: 0, name: "Open branch: Why does this matter?" }, "settled sidebar tiles should expose named link semantics without activity state");
  await sidebarTile.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('.crumb[aria-current="page"]')?.textContent === "Euler branch");

  const breadcrumbContract = await page.locator("#breadcrumb").evaluate((nav) => {
    const crumbs = [...nav.querySelectorAll(".crumb:not(.crumb-canvas)")];
    crumbs[0].__s9Identity = "root-crumb";
    crumbs[1].__s9Identity = "child-crumb";
    return {
      tag: nav.tagName,
      label: nav.getAttribute("aria-label"),
      prior: { role: crumbs[0].getAttribute("role"), tabIndex: crumbs[0].tabIndex },
      current: { current: crumbs[1].getAttribute("aria-current"), tabIndex: crumbs[1].getAttribute("tabindex") },
    };
  });
  assert.deepEqual(breadcrumbContract, {
    tag: "NAV", label: "Breadcrumb", prior: { role: "link", tabIndex: 0 }, current: { current: "page", tabIndex: null },
  }, "breadcrumbs should expose a landmark, linked ancestors, and a non-focusable current page");
  await page.locator('.crumb[role="link"]:not(.crumb-canvas)').focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('.crumb[aria-current="page"]')?.textContent === "Web Smoke");
  assert.equal(await page.locator('.crumb[aria-current="page"]').evaluate((crumb) => crumb.__s9Identity), "root-crumb", "breadcrumb nodes should be reused when their state changes");
  assert.equal(await streamedSidebarTile.evaluate((tile) => tile.__s9Identity),
    "pending-stream-tile", "sidebar nodes should be reused after navigating away and back");
  await streamedSidebarTile.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('.crumb[aria-current="page"]')?.textContent === "Euler branch");
  assert.equal(await page.locator('.crumb[aria-current="page"]').evaluate((crumb) => crumb.__s9Identity), "child-crumb", "breadcrumb child identity should survive lineage removal and restoration");

  const contextStrip = page.locator('.reader-context[role="link"]');
  assert.deepEqual(await contextStrip.evaluate((strip) => ({ tabIndex: strip.tabIndex, name: strip.getAttribute("aria-label") })),
    { tabIndex: 0, name: "See this in its original context" }, "linked reader context should be a named tabbable link");
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false });
    window.__s9OriginFlashObserver = new MutationObserver(() => {
      if (document.querySelector('mark[data-child].mark-flash')) window.__s9OriginFlashed = true;
    });
    window.__s9OriginFlashObserver.observe(document.getElementById("reader-main"), { subtree: true, attributes: true, attributeFilter: ["class"] });
  });
  await contextStrip.focus();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => document.querySelector('.crumb[aria-current="page"]')?.textContent === "Web Smoke");
  await page.waitForFunction(() => window.__s9OriginFlashed === true);
  assert.equal(await page.evaluate(() => { window.__s9OriginFlashObserver.disconnect(); return window.__s9OriginFlashed; }), true,
    "reader-context Enter should jump to and flash the origin");
  await page.evaluate(() => document.getElementById("reader-restore").click());
  await page.waitForFunction(() => !document.body.classList.contains("mode-flight"));
  await waitForCanvasText(page, "Euler identity connects rotation");

  const branchMark = page.locator('.card mark[data-child].mark-ready').first();
  assert.deepEqual(await branchMark.evaluate((mark) => ({ tabIndex: mark.tabIndex, role: mark.getAttribute("role"), name: mark.getAttribute("aria-label") })),
    { tabIndex: 0, role: "link", name: "Open branch: Euler branch" }, "branch marks should expose keyboard navigation semantics and the branch title");
  await branchMark.hover();
  await page.waitForTimeout(350);
  assert.equal(await page.locator("#peek").count(), 0, "hovering a mark must not raise any peek surface — marks are plain links");

  await page.focus("#t-theme");
  const visitedTabStops = new Set([await page.evaluate(() => {
    const start = document.querySelector("#t-theme");
    return start?.id || `${start?.tagName}:${[...document.querySelectorAll(start?.tagName || "*")].indexOf(start)}`;
  })]);
  for (let i = 0; i < 40; i += 1) {
    await page.keyboard.press("Tab");
    const tabStop = await page.evaluate(() => {
      const active = document.activeElement;
      return {
        isBranchMark: active?.matches('mark[data-child]') || false,
        key: active?.id || `${active?.tagName}:${[...document.querySelectorAll(active?.tagName || "*")].indexOf(active)}`,
      };
    });
    if (tabStop.isBranchMark) break;
    if (visitedTabStops.has(tabStop.key)) break;
    visitedTabStops.add(tabStop.key);
  }
  assert.equal(await page.evaluate(() => document.activeElement?.matches('mark[data-child]')), true, "branch marks should be reachable in the shared document Tab order");
  assert.notEqual(await branchMark.evaluate((mark) => getComputedStyle(mark).outlineStyle), "none", "focused branch marks should show a keyboard ring");

  // Enter (and click) on a canvas mark dives the canvas to the answer card —
  // it stays in canvas mode and flashes the card, never opening a popup.
  // The flash class lives a single frame, so watch for it with an observer.
  const armFlashProbe = () => page.evaluate(() => {
    window.__markDiveFlashed = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector(".card:not(.root).flash")) { window.__markDiveFlashed = true; observer.disconnect(); }
    });
    observer.observe(document.getElementById("world"), { subtree: true, attributes: true, attributeFilter: ["class"] });
  });
  await armFlashProbe();
  await page.keyboard.press("Enter");
  await page.waitForFunction(() => window.__markDiveFlashed === true);
  assert.equal(await page.evaluate(() => document.body.classList.contains("mode-canvas")), true, "Enter on a canvas mark must stay in canvas and dive to the card");
  await page.waitForTimeout(400);
  await zoomToFit(page); // the dive moved the parent's mark off-screen — refit first
  await page.waitForTimeout(400);
  await armFlashProbe();
  await branchMark.click();
  await page.waitForFunction(() => window.__markDiveFlashed === true);
  assert.equal(await page.evaluate(() => document.body.classList.contains("mode-canvas")), true, "clicking a canvas mark must stay in canvas and dive to the card");

  await page.waitForSelector("body.mode-canvas");
  await zoomToFit(page); // leave the mark-dive zoom behind so removal is measured from a neutral view
  await page.waitForTimeout(400);
  const undoChild = page.locator('.card:not(.root)', { hasText: "Euler identity connects rotation" });
  const undoChildId = await undoChild.getAttribute("data-id");
  await undoChild.locator('.card-btn[aria-label="Collapse card"]').click();
  const branchBeforeUndo = await undoChild.evaluate((card) => ({
    left: card.style.left, top: card.style.top, width: card.style.width,
    collapsed: card.classList.contains("collapsed"), text: card.textContent,
  }));
  await undoChild.locator(".card-more").focus();
  await page.keyboard.press("Enter");
  const undoCardMenu = page.locator("#cardmenu");
  await undoCardMenu.locator("#cm-delete").focus();
  await page.keyboard.press("Enter");
  await page.waitForSelector(`.card[data-id="${undoChildId}"]`, { state: "detached" });
  await page.waitForSelector("#branch-undo.visible");
  assert.equal(await page.locator("#confirm").count(), 0, "the old branch confirmation surface must be removed entirely");
  const undoToastCraft = await page.locator("#branch-undo").evaluate((toast) => {
    const style = getComputedStyle(toast);
    return {
      role: toast.getAttribute("role"), live: toast.getAttribute("aria-live"), message: toast.querySelector("[data-notice-message]").textContent,
      action: toast.querySelector("[data-notice-action]").textContent, shadow: style.boxShadow, radius: style.borderRadius,
    };
  });
  assert.deepEqual({ role: undoToastCraft.role, live: undoToastCraft.live, message: undoToastCraft.message, action: undoToastCraft.action },
    { role: "status", live: "polite", message: "Branch removed", action: "Undo" },
    "the undo toast should be a concise accessible status surface");
  assert.notEqual(undoToastCraft.shadow, "none", "the undo toast should use the shared elevated-surface craft");
  assert(Number.parseFloat(undoToastCraft.radius) > 0, "the undo toast should use the shared rounded-surface craft");
  await page.locator("#branch-undo [data-notice-action]").click();
  await page.waitForSelector(`.card[data-id="${undoChildId}"]`);
  assert.deepEqual(await page.locator(`.card[data-id="${undoChildId}"]`).evaluate((card) => ({
    left: card.style.left, top: card.style.top, width: card.style.width,
    collapsed: card.classList.contains("collapsed"), text: card.textContent,
  })), branchBeforeUndo, "Undo should restore the branch position, collapsed state, and content exactly");
  assert.equal(await page.locator(`path[data-child="${undoChildId}"]`).count(), 1, "Undo should restore the branch edge");
  assert.equal(await page.locator(`mark[data-child="${undoChildId}"]`).count(), 1, "Undo should restore the branch origin mark");
  await page.locator(`.card[data-id="${undoChildId}"] .card-btn[aria-label="Expand card"]`).click();

  // Export while the child is the current node so the frozen reader opens with
  // a parent crumb (mark clicks no longer change the current node).
  await page.evaluate(() => document.querySelector(".card.current [aria-label=\'Expand document\']").click());
  await page.waitForFunction(() => !document.body.classList.contains("mode-flight"));
  await page.locator('.side-item[role="link"]').first().click();
  await page.locator("#reader-main", { hasText: "Euler identity connects rotation" }).waitFor();
  await page.evaluate(() => document.getElementById("reader-restore").click());
  await page.waitForFunction(() => !document.body.classList.contains("mode-flight"));
  const branchFrozenHtml = await page.evaluate(() => window.__rabbitholeTest.exportSnapshot());
  const branchFrozenPage = await context.newPage();
  await branchFrozenPage.setContent(branchFrozenHtml, { waitUntil: "load" });
  await branchFrozenPage.evaluate(() => document.querySelector(".card.current [aria-label=\'Expand document\']").click());
  await branchFrozenPage.waitForFunction(() => !document.body.classList.contains("mode-flight"));
  assert.deepEqual(await branchFrozenPage.locator("#breadcrumb").evaluate((nav) => ({ tag: nav.tagName, label: nav.getAttribute("aria-label") })),
    { tag: "NAV", label: "Breadcrumb" }, "frozen reader should preserve breadcrumb landmark semantics");
  await branchFrozenPage.locator('.crumb[role="link"]:not(.crumb-canvas)').focus();
  await branchFrozenPage.keyboard.press("Enter");
  await branchFrozenPage.waitForFunction(() => document.querySelectorAll("#breadcrumb .crumb:not(.crumb-canvas)").length === 1);
  const frozenSidebar = branchFrozenPage.locator('.side-item[role="link"]').first();
  assert.equal(await frozenSidebar.evaluate((tile) => tile.tabIndex), 0,
    "frozen margin notes should remain keyboard navigable");
  await frozenSidebar.focus();
  await branchFrozenPage.keyboard.press("Enter");
  await branchFrozenPage.waitForFunction(() => document.querySelectorAll("#breadcrumb .crumb:not(.crumb-canvas)").length > 1);
  await branchFrozenPage.locator('.crumb[role="link"]:not(.crumb-canvas)').focus();
  await branchFrozenPage.keyboard.press("Enter");
  await branchFrozenPage.waitForFunction(() => document.querySelectorAll("#breadcrumb .crumb:not(.crumb-canvas)").length === 1);
  await branchFrozenPage.evaluate(() => document.getElementById("reader-restore").click());
  await branchFrozenPage.waitForFunction(() => !document.body.classList.contains("mode-flight"));
  const frozenMark = branchFrozenPage.locator('.card mark[data-child].mark-ready').first();
  await frozenMark.focus();
  await branchFrozenPage.evaluate(() => {
    window.__markDiveFlashed = false;
    const observer = new MutationObserver(() => {
      if (document.querySelector(".card:not(.root).flash")) { window.__markDiveFlashed = true; observer.disconnect(); }
    });
    observer.observe(document.getElementById("world"), { subtree: true, attributes: true, attributeFilter: ["class"] });
  });
  await branchFrozenPage.keyboard.press("Enter");
  await branchFrozenPage.waitForFunction(() => window.__markDiveFlashed === true);
  assert.equal(await branchFrozenPage.evaluate(() => document.body.classList.contains("mode-canvas")), true,
    "Enter on a frozen canvas mark should dive to the card in place");
  await branchFrozenPage.close();

  await page.evaluate(() => document.querySelector(".card.current [aria-label=\'Expand document\']").click());
  await page.waitForFunction(() => !document.body.classList.contains("mode-flight"));
  await page.fill("#composer-text", "Go one layer deeper.");
  await page.click('#composer-actions [data-commit="ask"]');
  const followupRailCard = page.locator("#margin-notes .side-item", { hasText: "Go one layer deeper." });
  await followupRailCard.waitFor();
  await followupRailCard.click();
  await page.locator("#reader-main", { hasText: "Second branch explains the geometric view" }).waitFor();
  assert.equal(providerCalls, 3);

  await page.waitForTimeout(900);
  await page.reload({ waitUntil: "networkidle" });
  await page.waitForFunction(() => !!window.__rabbitholeTest && !!document.querySelector(".card .doc-content[data-node-id]"));
  const reloadedRaw = await page.evaluate(() => window.__rabbitholeTest.readStoredHole().then((hole) => JSON.stringify(hole)));
  assert(reloadedRaw.includes("Euler identity connects rotation"));
  assert(reloadedRaw.includes("Second branch explains the geometric view"));
  assert(!reloadedRaw.includes(MOCK_TOKEN), "backend storage hole record must not contain provider key");
  assert(!page.url().includes(MOCK_TOKEN), "URL must not contain provider key");

  await page.waitForSelector("body.mode-canvas");
  const finalBranch = page.locator('.card:not(.root)', { hasText: "Euler identity connects rotation" });
  const finalBranchId = await finalBranch.getAttribute("data-id");
  const subtreeBeforeKeyboardUndo = await readCanvasSubtree(page, finalBranchId);
  assert.equal(subtreeBeforeKeyboardUndo.length, 2, "the deletion fixture should contain a branch and its descendant");
  await deleteCardBranch(page, finalBranch);
  await page.waitForFunction((ids) => ids.every((id) => !document.querySelector(`.card[data-id="${id}"]`)), subtreeBeforeKeyboardUndo.map((node) => node.id));
  await page.waitForSelector("#branch-undo.visible");
  await page.keyboard.press("Control+z");
  await page.waitForFunction((ids) => ids.every((id) => document.querySelector(`.card[data-id="${id}"]`)), subtreeBeforeKeyboardUndo.map((node) => node.id));
  assert.deepEqual(await readCanvasSubtree(page, finalBranchId), subtreeBeforeKeyboardUndo,
    "Cmd+Z should restore every node in the subtree with exact content, positions, sizes, and collapsed state");
  assert.equal(await page.locator("#branch-undo.visible").count(), 0, "Cmd+Z should dismiss the active undo toast");
  for (const node of subtreeBeforeKeyboardUndo) {
    assert.equal(await page.locator(`path[data-child="${node.id}"]`).count(), 1, `Undo should restore the edge for ${node.id}`);
  }

  const descendantId = subtreeBeforeKeyboardUndo.find((node) => node.parent_id === finalBranchId).id;
  await deleteCardBranch(page, page.locator(`.card[data-id="${descendantId}"]`));
  await page.waitForSelector("#branch-undo.visible");
  await deleteCardBranch(page, page.locator(`.card[data-id="${finalBranchId}"]`));
  await page.waitForSelector(`.card[data-id="${finalBranchId}"]`, { state: "detached" });
  await page.locator("#branch-undo [data-notice-action]").click();
  await page.waitForSelector(`.card[data-id="${finalBranchId}"]`);
  assert.equal(await page.locator(`.card[data-id="${descendantId}"]`).count(), 0,
    "removing a second branch should commit the first removal and offer Undo only for the newest one");

  await deleteCardBranch(page, page.locator(`.card[data-id="${finalBranchId}"]`));
  await page.waitForSelector("#branch-undo.visible");
  await page.waitForSelector("#branch-undo:not(.visible)", { state: "attached", timeout: 8000 });
  await page.waitForFunction(async () => (await window.__rabbitholeTest.readStoredHole()).nodes.every((node) => node.parent_id === null));
  assert.equal(await page.locator(".card:not(.root)").count(), 0, "an expired undo toast should leave the subtree deletion final");

  const external = requests.filter((url) => !url.startsWith(baseUrl));
  assert(external.length > 0, "provider and key validation should have been called");
  assert(external.every((url) => url.startsWith(BRIDGE_URL + "/bridge/")), `unexpected external request(s): ${external.join(", ")}`);
  await context.close();
}

// The composer action row's rest/draft swap, read from computed styles.
async function composerRowState(page, selector) {
  return page.locator(selector).evaluate((row) => ({
    lensesVisible: Array.from(row.querySelectorAll(".lens")).every((button) => getComputedStyle(button).display !== "none"),
    commitsHidden: Array.from(row.querySelectorAll(".ask-commit")).every((button) => getComputedStyle(button).display === "none"),
  }));
}

async function zoomToFit(page) {
  await page.keyboard.press("Control+K");
  await page.fill("#pal-text", "Zoom to fit");
  await page.press("#pal-text", "Enter");
  await page.waitForSelector("#palette", { state: "hidden" });
}

/* Playwright's waitForFunction resolves on a returned Promise rather than its
   value, so anything that must observe the persisted store polls it here. */
async function waitForStoredHole(page, predicate, what, timeout = 8000) {
  const deadline = Date.now() + timeout;
  let hole = null;
  while (Date.now() < deadline) {
    hole = await page.evaluate(() => window.__rabbitholeTest.readStoredHole());
    if (hole && predicate(hole)) return hole;
    await page.waitForTimeout(120);
  }
  throw new Error(`timed out waiting for ${what}: ${JSON.stringify(hole?.nodes?.map((node) => [node.id, node.markdown]))}`);
}

/* Promote a docked note to a card through its own popover, the way a human
   does: click the dot, click Place on canvas, wait for the flight to land. */
async function deleteCardBranch(page, card) {
  await card.locator(".card-more").click();
  const cardMenu = page.locator("#cardmenu");
  await cardMenu.waitFor({ state: "visible" });
  await cardMenu.locator("#cm-delete").click();
}

async function readCanvasSubtree(page, rootId) {
  return page.evaluate(async (targetId) => {
    const hole = await window.__rabbitholeTest.readStoredHole();
    const byParent = new Map();
    for (const node of hole.nodes) {
      const siblings = byParent.get(node.parent_id) || [];
      siblings.push(node);
      byParent.set(node.parent_id, siblings);
    }
    const ids = [];
    const visit = (id) => {
      ids.push(id);
      for (const child of byParent.get(id) || []) visit(child.id);
    };
    visit(targetId);
    return ids.map((id) => {
      const node = hole.nodes.find((candidate) => candidate.id === id);
      const card = document.querySelector(`.card[data-id="${id}"]`);
      return {
        id: node.id, parent_id: node.parent_id, title: node.title, markdown: node.markdown,
        origin: node.origin, position: node.position, size: node.size, collapsed: node.collapsed,
        status: node.status, extensions: node.extensions,
        card: { left: card.style.left, top: card.style.top, width: card.style.width, collapsed: card.classList.contains("collapsed") },
      };
    });
  }, rootId);
}

async function createDocument(page, markdown) {
  const previous = await page.evaluate(() => window.__rabbitholeTest?.currentHoleId?.() || "");
  await page.evaluate((value) => window.__rabbitholeTest.createDocument(value), markdown);
  await page.waitForFunction((oldId) => {
    const id = window.__rabbitholeTest?.currentHoleId?.();
    return id && id !== oldId;
  }, previous);
  await page.waitForSelector(".card .doc-content[data-node-id]");
  return page.evaluate(() => window.__rabbitholeTest.currentHoleId());
}

async function ensureRailOpen(page) {
  if (await page.getAttribute("#t-rail", "aria-expanded") !== "true") {
    await page.click("#t-rail");
  }
  await page.waitForSelector("#web-rail.open");
}

async function waitForCanvasText(page, text) {
  await page.locator(".card", { hasText: text }).first().waitFor();
}

async function selectText(page, needle, rootSelector = ".card .doc-content[data-node-id]") {
  await selectVisibleText(page, { text: needle, rootSelector });
}
