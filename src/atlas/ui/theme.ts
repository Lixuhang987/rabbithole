import { useCallback, useEffect, useState } from "react";
import type { GraphThemePalette } from "./graph/types.js";

export type ThemePreference = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";

const THEME_KEY = "rh-theme";

function readQueryTheme(): ResolvedTheme | null {
  try {
    const param = new URLSearchParams(window.location.search).get("theme");
    return param === "light" || param === "dark" ? param : null;
  } catch {
    return null;
  }
}

function readStoredPreference(): ThemePreference {
  try {
    const saved = localStorage.getItem(THEME_KEY);
    return saved === "light" || saved === "dark" ? saved : "system";
  } catch {
    return "system";
  }
}

function systemTheme(): ResolvedTheme {
  try {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function resolveTheme(preference: ThemePreference): ResolvedTheme {
  return preference === "system" ? systemTheme() : preference;
}

export function applyAtlasTheme(
  preference: ThemePreference,
  queryOverride?: ResolvedTheme | null,
): ResolvedTheme {
  const resolved = queryOverride ?? resolveTheme(preference);
  document.documentElement.dataset.theme = resolved;
  return resolved;
}

export function useAtlasTheme() {
  const [queryOverride, setQueryOverride] = useState<ResolvedTheme | null>(() => readQueryTheme());
  const [preference, setPreferenceState] = useState<ThemePreference>(() => readStoredPreference());
  const [resolved, setResolved] = useState<ResolvedTheme>(() =>
    applyAtlasTheme(readStoredPreference(), readQueryTheme()),
  );

  useEffect(() => {
    const next = applyAtlasTheme(preference, queryOverride);
    setResolved(next);
  }, [preference, queryOverride]);

  useEffect(() => {
    if (preference !== "system" || queryOverride) return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = () => {
      setResolved(applyAtlasTheme("system", null));
    };
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [preference, queryOverride]);

  const setPreference = useCallback((next: ThemePreference) => {
    setQueryOverride(null);
    try {
      if (next === "system") localStorage.removeItem(THEME_KEY);
      else localStorage.setItem(THEME_KEY, next);
    } catch {
      // Ignore storage errors
    }
    setPreferenceState(next);
  }, []);

  const cycleTheme = useCallback(() => {
    const order: ThemePreference[] = ["system", "light", "dark"];
    const idx = order.indexOf(preference);
    const next = order[(idx + 1) % order.length] ?? "system";
    setPreference(next);
  }, [preference, setPreference]);

  return { preference, resolved, setPreference, cycleTheme };
}

function cssVar(style: CSSStyleDeclaration, name: string, fallback: string): string {
  const val = style.getPropertyValue(name).trim();
  return val || fallback;
}

export function readGraphThemePalette(): GraphThemePalette {
  const style = getComputedStyle(document.documentElement);
  const isDark = document.documentElement.dataset.theme === "dark";
  const bg = cssVar(style, "--bg", "");
  const fg = cssVar(style, "--fg", "");
  const fgBold = cssVar(style, "--fg-bold", fg);
  const fgDim = cssVar(style, "--fg-dim", fg);
  const fgFaint = cssVar(style, "--fg-faint", fgDim);
  const accent = cssVar(style, "--accent", fgBold);
  const edge = cssVar(style, "--edge", fgFaint);
  const warn = cssVar(style, "--warn", accent);
  const success = cssVar(style, "--success", accent);
  const danger = cssVar(style, "--danger", warn);
  const fontFamily = cssVar(style, "--font-ui", "sans-serif");

  return {
    isDark,
    bg,
    nodeConcept: fgDim,
    nodeConceptStrong: fgBold,
    nodeModule: fg,
    nodeFrontier: success,
    nodeHighlight: accent,
    nodeNeighbor: fgBold,
    edgeRest: edge,
    edgeHighlight: accent,
    edgeCausal: warn,
    edgeContrast: danger,
    edgeResonance: accent,
    labelPrimary: fgBold,
    labelMuted: fgDim,
    fontFamily,
  };
}
