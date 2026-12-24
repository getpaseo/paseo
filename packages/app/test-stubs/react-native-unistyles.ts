import { createElement, useSyncExternalStore, type ElementType } from "react";
import { lightHighlightColors } from "@getpaseo/highlight/themes";
import { lightTheme, REGISTERED_THEMES, type Theme } from "../src/styles/theme";

const pinnedTheme = {
  colorScheme: "light",
  // The light theme's colours, so a `withUnistyles` mapping finds every key it reads, with the
  // values below pinned so a test can name the colour it expects.
  colors: {
    ...lightTheme.colors,
    syntax: lightHighlightColors,
    foreground: "#111111",
    foregroundMuted: "#666666",
    statusSuccess: "#15803d",
    statusDanger: "#b91c1c",
    statusWarning: "#d97706",
    statusMerged: "#7c3aed",
    // Same rule as the real theme: the status color at 12%.
    statusSuccessTint: "#15803d1f",
    statusDangerTint: "#b91c1c1f",
    statusWarningTint: "#d977061f",
    // The light band's values, so a test can name the colour it expects.
    statusDotSuccess: "#299f51",
    statusDotDanger: "#f12e2f",
    statusDotWarning: "#b37824",
    statusDotRunning: "#268ae0",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    destructive: "#dc2626",
    destructiveForeground: "#ffffff",
    surface1: "#fafafa",
    surface2: "#f4f4f5",
    surface3: "#e4e4e7",
    surfaceSidebar: lightTheme.colors.surfaceSidebar,
    border: "#e4e4e7",
    borderAccent: "#a1a1aa",
    palette: {
      amber: { 500: "#f59e0b" },
      blue: { 300: "#93c5fd", 400: "#60a5fa" },
      green: { 400: "#4ade80", 500: "#22c55e" },
      yellow: { 400: "#facc15" },
      zinc: { 600: "#52525b" },
      red: { 300: "#fca5a5" },
      white: "#ffffff",
    },
  },
  borderWidth: { 1: 1 },
  spacing: [0, 4, 8, 12, 16, 20, 24, 28, 32],
  fontSize: {
    xs: 12,
    sm: 14,
    base: 16,
  },
  fontFamily: {
    ui: "sans-serif",
    mono: "monospace",
  },
  fontWeight: {
    normal: "400",
    medium: "500",
  },
  borderRadius: {
    base: 4,
    md: 6,
    lg: 8,
    xl: 12,
    full: 9999,
  },
  iconSize: { sm: 16, md: 20 },
  opacity: { 50: 0.5 },
  shadow: {
    sm: {
      shadowColor: "rgba(0, 0, 0, 0.02)",
      shadowOffset: { width: 0, height: 2 },
      shadowRadius: 8,
      elevation: 2,
    },
    md: {
      shadowColor: "rgba(0, 0, 0, 0.04)",
      shadowOffset: { width: 0, height: 4 },
      shadowRadius: 16,
      elevation: 4,
    },
    lg: {
      shadowColor: "rgba(0, 0, 0, 0.08)",
      shadowOffset: { width: 0, height: 8 },
      shadowRadius: 24,
      elevation: 8,
    },
  },
};

// Typed as strings: the light theme's ANSI colors are literals, which another theme's would not fit.
const terminal: Record<keyof typeof lightTheme.colors.terminal, string> =
  lightTheme.colors.terminal;

// Tokens a test does not pin come from the real light theme, so a style or `uniProps` mapping
// that reads one (the markdown renderer reads `colors.terminal`) gets a value instead of crashing.
const testTheme = {
  ...lightTheme,
  ...pinnedTheme,
  colors: {
    ...lightTheme.colors,
    ...pinnedTheme.colors,
    terminal,
    palette: { ...lightTheme.colors.palette, ...pinnedTheme.colors.palette },
  },
  fontSize: {
    ...lightTheme.fontSize,
    ...pinnedTheme.fontSize,
  },
  iconSize: {
    ...lightTheme.iconSize,
    ...pinnedTheme.iconSize,
  },
};

let activeTheme = testTheme;
const themeListeners = new Set<() => void>();
const subscribeTheme = (listener: () => void) => {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
};
const getThemeSnapshot = () => activeTheme;
const paint = (theme: typeof testTheme) => {
  activeTheme = theme;
  for (const listener of themeListeners) listener();
};

/**
 * Paints mounted components in `colors` until the returned function puts the previous theme back.
 * Registered themes, which `UnistylesRuntime.getTheme` reads, stay as they are.
 */
export function paintTestColors(colors: Theme["colors"]): () => void {
  const previous = activeTheme;
  paint({ ...testTheme, colors });
  return () => paint(previous);
}

const testRuntime = { insets: { top: 0, right: 0, bottom: 0, left: 0 } };

type StyleFactory<T> = (theme: typeof testTheme, runtime: typeof testRuntime) => T;

function isStyleFactory<T>(styles: T | StyleFactory<T>): styles is StyleFactory<T> {
  return typeof styles === "function";
}

// The app's breakpoints (src/styles/unistyles.ts), widest first.
const BREAKPOINTS: [string, number][] = [
  ["xl", 1200],
  ["lg", 992],
  ["md", 600],
  ["sm", 576],
  ["xs", 0],
];
const BREAKPOINT_NAMES = new Set(BREAKPOINTS.map(([name]) => name));

function isBreakpointValue(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => BREAKPOINT_NAMES.has(key));
}

/** Picks a breakpoint value for the window's width, the way Unistyles does at runtime. */
function resolveBreakpointValue(value: Record<string, unknown>): unknown {
  const width = typeof window === "undefined" ? 0 : window.innerWidth;
  for (const [name, minWidth] of BREAKPOINTS) {
    if (width >= minWidth && name in value) return value[name];
  }
  return undefined;
}

function resolveStyle(style: unknown): unknown {
  if (typeof style === "function") {
    return (...args: unknown[]) => resolveStyle(style(...args));
  }
  if (typeof style !== "object" || style === null || Array.isArray(style)) return style;
  return Object.fromEntries(
    Object.entries(style).map(([key, value]) => [
      key,
      isBreakpointValue(value) ? resolveBreakpointValue(value) : value,
    ]),
  );
}

function resolveStyles<T>(styles: T): T {
  if (typeof styles !== "object" || styles === null) return styles;
  return Object.fromEntries(
    Object.entries(styles).map(([name, style]) => [name, resolveStyle(style)]),
  ) as T;
}

/**
 * As on native: reading a style returns the active theme's values, and an object already read keeps
 * the values it was read with. Nothing repaints an object a component holds on to.
 */
function createThemedStyles<T>(factory: StyleFactory<T>): T {
  const initial = resolveStyles(factory(testTheme, testRuntime));
  const snapshots = new WeakMap<typeof testTheme, T>([[testTheme, initial]]);
  const snapshot = () => {
    const known = snapshots.get(activeTheme);
    if (known) return known;
    const next = resolveStyles(factory(activeTheme, testRuntime));
    snapshots.set(activeTheme, next);
    return next;
  };
  const styles = {};
  for (const name of Object.keys(initial as object) as (keyof T & string)[]) {
    Object.defineProperty(styles, name, { enumerable: true, get: () => snapshot()[name] });
  }
  return styles as T;
}

export const StyleSheet = {
  absoluteFill: { position: "absolute", left: 0, right: 0, top: 0, bottom: 0 } as const,
  create: <T>(styles: T | StyleFactory<T>): T =>
    isStyleFactory(styles) ? createThemedStyles(styles) : resolveStyles(styles),
  addChangeListener: (listener: () => void) => subscribeTheme(listener),
};

type UniPropsMapping = (theme: typeof testTheme, runtime: object) => Record<string, unknown>;

/**
 * Applies the theme mapping and `uniProps` with the test theme, the way Unistyles maps theme values
 * onto props: mapped props first, then `uniProps`, then the props the caller passed.
 */
export const withUnistyles = <T>(Component: T, mapping?: UniPropsMapping): T => {
  function ThemedComponent({ uniProps, ...props }: { uniProps?: UniPropsMapping }) {
    const theme = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
    // Explicit props win over mapped ones, as in Unistyles' `deepMergeObjects(mappings, uniProps, props)`.
    return createElement(Component as ElementType, {
      ...mapping?.(theme, {}),
      ...uniProps?.(theme, {}),
      ...props,
    });
  }
  return ThemedComponent as T;
};

export const useUnistyles = () => ({
  theme: useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot),
  rt: {},
  breakpoint: undefined,
});

const runtimeThemes: Record<string, typeof testTheme> = {
  ...(REGISTERED_THEMES as unknown as Record<string, typeof testTheme>),
};
let activeThemeName = "light";

export const UnistylesRuntime = {
  get themeName() {
    return activeThemeName;
  },
  set themeName(name: string) {
    activeThemeName = name;
  },
  hasAdaptiveThemes: false,
  setTheme: (name: string) => {
    // As in Unistyles: selecting another theme repaints mounted components.
    if (name === activeThemeName) return;
    activeThemeName = name;
    paint(runtimeThemes[name] ?? testTheme);
  },
  setAdaptiveThemes: (enabled: boolean) => {
    UnistylesRuntime.hasAdaptiveThemes = enabled;
  },
  updateTheme: (name: string, updater: (current: typeof testTheme) => typeof testTheme) => {
    const current = runtimeThemes[name] ?? testTheme;
    runtimeThemes[name] = updater(current);
    if (name === activeThemeName) paint(updater(activeTheme));
  },
  getTheme: (name: string = activeThemeName) => runtimeThemes[name] ?? testTheme,
};
