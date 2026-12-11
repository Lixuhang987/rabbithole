import mermaidScriptUrl from "@mermaid-js/tiny/dist/mermaid.tiny.js?url";
import DOMPurify from "dompurify";
import type { ResolvedTheme } from "./theme.js";

interface MermaidRenderResult {
  svg: string;
}

interface MermaidApi {
  initialize(config: Record<string, unknown>): void;
  render(id: string, text: string): Promise<MermaidRenderResult>;
}

const MERMAID_SCRIPT_ATTR = "data-atlas-mermaid-runtime";

const SVG_SANITIZE_CONFIG = {
  USE_PROFILES: { html: true, svg: true, svgFilters: true },
  ADD_TAGS: ["style"],
  ADD_ATTR: ["style"],
  FORCE_BODY: true,
  FORBID_TAGS: ["script", "iframe", "object", "embed", "form"],
  FORBID_ATTR: ["srcdoc"],
};

let runtimePromise: Promise<MermaidApi> | null = null;
let renderQueue: Promise<unknown> = Promise.resolve();
let renderCounter = 0;

function readGlobalMermaid(): MermaidApi | null {
  const candidate = (globalThis as { mermaid?: unknown }).mermaid;
  if (
    candidate &&
    typeof candidate === "object" &&
    "initialize" in candidate &&
    "render" in candidate &&
    typeof (candidate as MermaidApi).initialize === "function" &&
    typeof (candidate as MermaidApi).render === "function"
  ) {
    return candidate as MermaidApi;
  }
  return null;
}

export function loadAtlasMermaidRuntime(): Promise<MermaidApi> {
  const existing = readGlobalMermaid();
  if (existing) return Promise.resolve(existing);

  if (!runtimePromise) {
    runtimePromise = new Promise<MermaidApi>((resolve, reject) => {
      const existingScript = document.querySelector<HTMLScriptElement>(
        `script[${MERMAID_SCRIPT_ATTR}="true"]`,
      );
      const script = existingScript ?? document.createElement("script");

      const onLoad = () => {
        const loaded = readGlobalMermaid();
        if (loaded) {
          resolve(loaded);
        } else {
          runtimePromise = null;
          reject(new Error("Mermaid runtime loaded without exposing its browser API"));
        }
      };

      const onError = () => {
        runtimePromise = null;
        reject(new Error("Unable to load the Mermaid runtime"));
      };

      script.addEventListener("load", onLoad, { once: true });
      script.addEventListener("error", onError, { once: true });

      if (!existingScript) {
        script.src = mermaidScriptUrl;
        script.async = true;
        script.setAttribute(MERMAID_SCRIPT_ATTR, "true");
        (document.head || document.documentElement).appendChild(script);
      } else {
        const alreadyLoaded = readGlobalMermaid();
        if (alreadyLoaded) resolve(alreadyLoaded);
      }
    });
  }

  return runtimePromise;
}

export function renderAtlasMermaidSvg(source: string, theme: ResolvedTheme): Promise<string> {
  const task = renderQueue.then(async () => {
    const runtime = await loadAtlasMermaidRuntime();
    runtime.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      suppressErrorRendering: true,
      theme: theme === "dark" ? "dark" : "default",
      flowchart: { htmlLabels: false, useMaxWidth: false },
      sequence: { useMaxWidth: true },
    });
    renderCounter += 1;
    const result = await runtime.render(`atlas-mermaid-${renderCounter}`, source);
    const sanitized = DOMPurify.sanitize(result.svg || "", SVG_SANITIZE_CONFIG);
    if (!sanitized.includes("<svg")) {
      throw new Error("Mermaid produced no SVG output");
    }
    return sanitized;
  });

  renderQueue = task.catch(() => undefined);
  return task;
}
