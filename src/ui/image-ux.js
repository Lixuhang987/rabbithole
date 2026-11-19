import { isDocumentImagePath } from "../core/document-image-path.js";
import { closeLightbox, disposeLightbox, openLightbox } from "./lightbox.js";

// ===========================================================================
// MARKDOWN IMAGE UX
// ===========================================================================
let imageResizeMemory = {};
let activeImageResizeCleanup = null;
const IMAGE_MIN_WIDTH = 120;

function noop() {}

function imageSurfaceScale(dc) {
  if (!dc || !dc.offsetWidth) return 1;
  const rect = dc.getBoundingClientRect();
  return rect.width ? rect.width / dc.offsetWidth : 1;
}
function imageMemoryKey(dc, img, index, surfaceKey) {
  const nodeId = (dc && dc.dataset && dc.dataset.nodeId) || "doc";
  return String(surfaceKey || "surface") + ":" + nodeId + ":" + index + ":" + (img.getAttribute("src") || "");
}
function clampImageWidth(dc, value) {
  const max = Math.max(IMAGE_MIN_WIDTH, dc ? dc.clientWidth : IMAGE_MIN_WIDTH);
  return Math.max(IMAGE_MIN_WIDTH, Math.min(max, value));
}
function nearestImageScrollContainer(el) {
  let cur = el ? el.parentElement : null;
  while (cur && cur !== document.body && cur !== document.documentElement) {
    const style = window.getComputedStyle(cur);
    const oy = style.overflowY;
    if ((oy === "auto" || oy === "scroll" || oy === "overlay") && cur.scrollHeight > cur.clientHeight + 1) return cur;
    cur = cur.parentElement;
  }
  return document.scrollingElement || document.documentElement;
}
function imageScrollScale(scroller) {
  if (!scroller || !scroller.offsetHeight) return 1;
  const rect = scroller.getBoundingClientRect();
  return rect.height ? rect.height / scroller.offsetHeight : 1;
}
function keepImageHandleAnchored(scroller, beforeRect, afterRect) {
  if (!scroller || !beforeRect || !afterRect) return;
  const delta = afterRect.bottom - beforeRect.bottom;
  if (!delta) return;
  scroller.scrollTop += delta / imageScrollScale(scroller);
}
function applyImageWidth(frame, width) {
  frame.style.width = Math.round(width) + "px";
  frame.dataset.rhResized = "1";
}
function resetImageWidth(frame, key) {
  frame.style.width = "";
  delete frame.dataset.rhResized;
  if (key) delete imageResizeMemory[key];
}
function beginImageResize(e, dc, frame, key, hideAsk, scheduleEdges) {
  if (e.button !== 0) return;
  e.preventDefault();
  e.stopPropagation();
  hideAsk();
  const scale = imageSurfaceScale(dc);
  const startX = e.clientX;
  const startW = frame.getBoundingClientRect().width / scale;
  const scroller = nearestImageScrollContainer(frame);
  try {
    e.currentTarget.setPointerCapture(e.pointerId);
  } catch (_e) {}
  function move(ev) {
    ev.preventDefault();
    ev.stopPropagation();
    const next = clampImageWidth(dc, startW + (ev.clientX - startX) / scale);
    const before = frame.getBoundingClientRect();
    applyImageWidth(frame, next);
    keepImageHandleAnchored(scroller, before, frame.getBoundingClientRect());
    imageResizeMemory[key] = next;
    scheduleEdges();
  }
  if (activeImageResizeCleanup) activeImageResizeCleanup();
  function done(ev) {
    if (ev) ev.stopPropagation();
    window.removeEventListener("pointermove", move, true);
    window.removeEventListener("pointerup", done, true);
    window.removeEventListener("pointercancel", done, true);
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch (_e) {}
    if (activeImageResizeCleanup === done) activeImageResizeCleanup = null;
    scheduleEdges();
  }
  activeImageResizeCleanup = done;
  window.addEventListener("pointermove", move, true);
  window.addEventListener("pointerup", done, true);
  window.addEventListener("pointercancel", done, true);
}
export function openImageLightbox(src, alt, trigger) {
  closeLightbox();
  const img = document.createElement("img");
  img.className = "rh-lightbox-img";
  img.src = src;
  img.alt = alt || "";
  img.draggable = false;
  if (trigger && trigger.dataset && trigger.dataset.rhPasted === "1") img.dataset.rhPasted = "1";
  return openLightbox({
    content: img,
    label: alt || "Image preview",
    trigger: trigger,
    variant: "image",
  });
}
export function disposeImageUx() {
  if (activeImageResizeCleanup) activeImageResizeCleanup();
  disposeLightbox();
  imageResizeMemory = {};
}
export function mountDocImages(dc, surfaceKey, { hideAsk = noop, scheduleEdges = noop } = {}) {
  if (!dc || !dc.querySelectorAll) return;
  const imgs = dc.querySelectorAll("img");
  for (let i = 0; i < imgs.length; i++) {
    const img = imgs[i];
    if (img.dataset.rhImgReady === "1") continue;
    if (img.closest(".viz, .viz-mounted")) continue;
    let frame =
      img.parentNode && img.parentNode.classList && img.parentNode.classList.contains("rh-img-frame")
        ? img.parentNode
        : null;
    if (!frame) {
      frame = document.createElement("span");
      frame.className = "rh-img-frame";
      img.parentNode.insertBefore(frame, img);
      frame.appendChild(img);
    }
    if (img.dataset.rhPasted === "1") frame.dataset.rhPasted = "1";
    const source = img.getAttribute("src");
    if (isDocumentImagePath(source)) {
      const showUnavailable = () => {
        img.alt = `Local image unavailable: ${source}`;
      };
      img.addEventListener("error", showUnavailable, { once: true });
      if (img.complete && !img.naturalWidth) showUnavailable();
    }
    const key = imageMemoryKey(dc, img, i, surfaceKey);
    img.dataset.rhImgReady = "1";
    img.tabIndex = 0;
    img.draggable = false;
    if (imageResizeMemory[key]) applyImageWidth(frame, imageResizeMemory[key]);
    const handle = document.createElement("button");
    handle.type = "button";
    handle.className = "rh-img-handle";
    handle.setAttribute("aria-label", "Resize image");
    handle.title = "Drag to resize · double-click to reset";
    frame.appendChild(handle);
    frame.addEventListener("pointerdown", function (e) {
      e.stopPropagation();
    });
    img.addEventListener("click", function (e) {
      e.preventDefault();
      e.stopPropagation();
      openImageLightbox(e.currentTarget.currentSrc || e.currentTarget.src, e.currentTarget.alt, e.currentTarget);
    });
    handle.addEventListener(
      "pointerdown",
      (function (f, k) {
        return function (e) {
          beginImageResize(e, dc, f, k, hideAsk, scheduleEdges);
        };
      })(frame, key),
    );
    handle.addEventListener(
      "dblclick",
      (function (f, k) {
        return function (e) {
          e.preventDefault();
          e.stopPropagation();
          const scroller = nearestImageScrollContainer(f);
          const before = f.getBoundingClientRect();
          resetImageWidth(f, k);
          keepImageHandleAnchored(scroller, before, f.getBoundingClientRect());
          scheduleEdges();
        };
      })(frame, key),
    );
  }
}
