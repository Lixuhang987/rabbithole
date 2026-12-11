import { AlertTriangle, Maximize2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { renderAtlasMermaidSvg } from "../mermaid-runtime.js";
import type { ResolvedTheme } from "../theme.js";

interface MermaidDiagramProps {
  source: string;
}

function readDocumentTheme(): ResolvedTheme {
  return document.documentElement.dataset.theme === "dark" ? "dark" : "light";
}

export function MermaidDiagram({ source }: MermaidDiagramProps) {
  const [theme, setTheme] = useState<ResolvedTheme>(() => readDocumentTheme());
  const [svgMarkup, setSvgMarkup] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [expanded, setExpanded] = useState<boolean>(false);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      setTheme(readDocumentTheme());
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorMessage(null);

    void renderAtlasMermaidSvg(source, theme)
      .then((svg) => {
        if (cancelled) return;
        setSvgMarkup(svg);
        setLoading(false);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setSvgMarkup("");
        setErrorMessage(error instanceof Error ? error.message : String(error));
        setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [source, theme]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [expanded]);

  if (errorMessage) {
    return (
      <div className="my-4 overflow-hidden rounded-xl border border-warn/40 bg-surface">
        <div className="flex items-center gap-2 border-b border-line bg-surface-head/70 px-3 py-2 text-xs text-warn">
          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
          <span>Mermaid 图表渲染失败，已回退显示源码</span>
        </div>
        <pre className="!my-0 !rounded-none !border-0 overflow-x-auto bg-code p-3.5 text-xs leading-relaxed">
          <code>{source}</code>
        </pre>
      </div>
    );
  }

  return (
    <>
      <div className="group relative my-4 rounded-xl border border-line bg-surface p-4">
        {loading && !svgMarkup ? (
          <div className="flex min-h-[72px] items-center justify-center text-xs text-ink-dim">
            正在绘制 Mermaid 图表…
          </div>
        ) : (
          <>
            <button
              type="button"
              onClick={() => setExpanded(true)}
              title="放大查看图表"
              aria-label="放大查看 Mermaid 图表"
              className="absolute top-2.5 right-2.5 inline-flex h-7 w-7 items-center justify-center rounded-md border border-line bg-surface/90 text-ink-dim opacity-0 shadow-xs transition-opacity group-hover:opacity-100 hover:bg-bar hover:text-ink-bold focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <Maximize2 className="h-3.5 w-3.5" />
            </button>
            <div
              role="img"
              aria-label="Mermaid diagram"
              onClick={() => setExpanded(true)}
              className="atlas-mermaid-svg cursor-zoom-in overflow-x-auto"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG is sanitized via DOMPurify in renderAtlasMermaidSvg
              dangerouslySetInnerHTML={{ __html: svgMarkup }}
            />
          </>
        )}
      </div>

      {expanded && svgMarkup && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Mermaid 图表放大预览"
          onClick={() => setExpanded(false)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-canvas/85 p-6 backdrop-blur-xs"
        >
          <div
            onClick={(event) => event.stopPropagation()}
            className="relative max-h-[90vh] w-full max-w-[92vw] overflow-auto rounded-2xl border border-line bg-surface p-6 shadow-xl"
          >
            <button
              type="button"
              onClick={() => setExpanded(false)}
              title="关闭"
              aria-label="关闭放大预览"
              className="absolute top-3 right-3 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-line bg-surface text-ink-dim hover:bg-bar hover:text-ink-bold"
            >
              <X className="h-4 w-4" />
            </button>
            <div
              className="atlas-mermaid-svg atlas-mermaid-svg-expanded flex min-h-[240px] items-center justify-center pt-4"
              // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG is sanitized via DOMPurify in renderAtlasMermaidSvg
              dangerouslySetInnerHTML={{ __html: svgMarkup }}
            />
          </div>
        </div>
      )}
    </>
  );
}
