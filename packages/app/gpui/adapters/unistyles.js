import React, { createContext, forwardRef, use, useSyncExternalStore } from "react";
import * as Native from "react-native";

// GPUI has Fabric but no Nitro/Unistyles shadow-tree bindings. StyleSheet.create
// caches resolved plain style objects per (themeName, themeVersion, breakpoint)
// and notifies subscribed React components through split theme/breakpoint
// contexts instead of wrapping every RN primitive in a GpuiThemed Fiber.
const SHEET_DEPS = Symbol("paseo.gpui.sheetDeps");
const RESOLVE_STYLE = Symbol("paseo.gpui.resolveStyle");
const UNSET = Symbol("paseo.gpui.unset");
const MAX_DYNAMIC_STYLE_CACHE = 64;
const containerDepsCache = new WeakMap();

const themeListeners = new Set();
const breakpointListeners = new Set();
const ThemeRevisionContext = createContext(null);
const BreakpointRevisionContext = createContext(null);

let themes = {};
const themeVersions = Object.create(null);
let themeName = "dark";
let adaptive = true;
let breakpoints = {};
let sortedBreakpoints = [];
let activeBreakpoint;
let currentColorScheme = Native.Appearance.getColorScheme() ?? "light";
let configured = false;
let themeRevision = 0;
let breakpointRevision = 0;

function getThemeVersion(name) {
  return themeVersions[name] ?? 0;
}

function resolveBreakpoint(width) {
  for (let i = sortedBreakpoints.length - 1; i >= 0; i -= 1) {
    if (sortedBreakpoints[i][1] <= width) return sortedBreakpoints[i][0];
  }
  return undefined;
}

function emitTheme() {
  themeRevision += 1;
  for (const listener of themeListeners) listener();
}

function emitBreakpoint() {
  breakpointRevision += 1;
  for (const listener of breakpointListeners) listener();
}

const subscribeTheme = (listener) => {
  themeListeners.add(listener);
  return () => themeListeners.delete(listener);
};

const subscribeBreakpoint = (listener) => {
  breakpointListeners.add(listener);
  return () => breakpointListeners.delete(listener);
};

const getThemeSnapshot = () => themeRevision;
const getBreakpointSnapshot = () => breakpointRevision;

const theme = () => themes[themeName];

const runtime = (tracker) => ({
  get themeName() {
    return themeName;
  },
  get colorScheme() {
    return currentColorScheme;
  },
  get screen() {
    if (tracker) tracker.usesBreakpoint = true;
    return Native.Dimensions.get("window");
  },
  insets: { top: 0, bottom: 0, left: 0, right: 0, ime: 0 },
  pixelRatio: Native.PixelRatio.get(),
  fontScale: Native.PixelRatio.getFontScale(),
  get breakpoint() {
    if (tracker) tracker.usesBreakpoint = true;
    return activeBreakpoint;
  },
});

Native.Dimensions.addEventListener("change", ({ window }) => {
  if (!configured) return;
  const width = window?.width ?? Native.Dimensions.get("window").width;
  const nextBreakpoint = resolveBreakpoint(width);
  if (nextBreakpoint !== activeBreakpoint) {
    activeBreakpoint = nextBreakpoint;
    emitBreakpoint();
  }
});

Native.Appearance.addChangeListener(({ colorScheme }) => {
  const nextScheme = colorScheme ?? "light";
  const schemeChanged = nextScheme !== currentColorScheme;
  currentColorScheme = nextScheme;
  let themeChanged = false;
  if (adaptive && themes[nextScheme] && themeName !== nextScheme) {
    themeName = nextScheme;
    themeChanged = true;
  }
  if (themeChanged || schemeChanged) emitTheme();
});

function isBreakpointMap(value, keys) {
  if (keys.length === 0) return false;
  for (let i = 0; i < keys.length; i += 1) {
    if (!(keys[i] in breakpoints)) return false;
  }
  return true;
}

function pickBreakpointValue(value, keys, width, depState) {
  let bestKey;
  let bestMin = -Infinity;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const min = breakpoints[key];
    if (min <= width && min >= bestMin) {
      bestMin = min;
      bestKey = key;
    }
  }
  return bestKey === undefined ? undefined : resolveResponsive(value[bestKey], width, depState);
}

function resolveResponsive(value, width, depState) {
  if (Array.isArray(value)) {
    let next = null;
    for (let i = 0; i < value.length; i += 1) {
      const resolved = resolveResponsive(value[i], width, depState);
      if (resolved !== value[i]) {
        if (!next) next = value.slice();
        next[i] = resolved;
      }
    }
    return next ?? value;
  }
  if (!value || typeof value !== "object") return value;
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  const keys = Object.keys(value);
  if (isBreakpointMap(value, keys)) {
    if (depState) depState.usesBreakpoint = true;
    return pickBreakpointValue(value, keys, width, depState);
  }
  let next = null;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const item = value[key];
    const resolved = resolveResponsive(item, width, depState);
    if (resolved !== item) {
      if (!next) next = { ...value };
      next[key] = resolved;
    }
  }
  return next ?? value;
}

function canCacheArgs(args) {
  if (args.length > 2) return false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    const type = typeof arg;
    if (
      arg !== null &&
      type !== "string" &&
      type !== "number" &&
      type !== "boolean" &&
      type !== "undefined"
    ) {
      return false;
    }
  }
  return true;
}

function tagResolvedStyle(styleObj, resolveLatest, sheetDeps) {
  if (!styleObj || typeof styleObj !== "object" || Array.isArray(styleObj)) return styleObj;
  if (Object.prototype.hasOwnProperty.call(styleObj, RESOLVE_STYLE)) return styleObj;
  Object.defineProperty(styleObj, RESOLVE_STYLE, { value: resolveLatest });
  Object.defineProperty(styleObj, SHEET_DEPS, { value: sheetDeps });
  return styleObj;
}

function wrapDynamicStyleFn(fn, width, depState, resolveKeyFn, sheetDeps) {
  const callCache = new Map();
  return (...args) => {
    const resolveLatest = () => resolveKeyFn()(...args);
    if (!canCacheArgs(args)) {
      return tagResolvedStyle(
        resolveResponsive(fn(...args), width, depState),
        resolveLatest,
        sheetDeps,
      );
    }
    let cacheKey;
    if (args.length === 0) {
      cacheKey = "__0";
    } else if (args.length === 1) {
      cacheKey = `${typeof args[0]}:${String(args[0])}`;
    } else {
      cacheKey = `${typeof args[0]}:${String(args[0])}\u0000${typeof args[1]}:${String(args[1])}`;
    }
    if (callCache.has(cacheKey)) return callCache.get(cacheKey);
    const resolved = tagResolvedStyle(
      resolveResponsive(fn(...args), width, depState),
      resolveLatest,
      sheetDeps,
    );
    if (callCache.size < MAX_DYNAMIC_STYLE_CACHE) callCache.set(cacheKey, resolved);
    return resolved;
  };
}

function inspectStyleDeps(target, flags) {
  if (!target) return;
  const direct = target[SHEET_DEPS];
  if (direct) {
    if (direct.theme) flags.theme = true;
    if (direct.breakpoint) flags.breakpoint = true;
    return;
  }
  if (typeof target === "function") {
    flags.theme = true;
    return;
  }
  if (typeof target !== "object") return;
  let cached = containerDepsCache.get(target);
  if (!cached) {
    cached = { theme: false, breakpoint: false };
    const values = Object.values(target);
    for (let i = 0; i < values.length; i += 1) {
      const childDeps = values[i]?.[SHEET_DEPS];
      if (childDeps) {
        if (childDeps.theme) cached.theme = true;
        if (childDeps.breakpoint) cached.breakpoint = true;
      }
    }
    containerDepsCache.set(target, cached);
  }
  if (cached.theme) flags.theme = true;
  if (cached.breakpoint) flags.breakpoint = true;
}

export function resolveStyle(value) {
  if (!value || typeof value !== "object") return value;
  if (value[RESOLVE_STYLE]) return value[RESOLVE_STYLE]();
  if (!Array.isArray(value)) return value;
  let next = null;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    const resolved = resolveStyle(item);
    if (resolved !== item) {
      if (!next) next = value.slice();
      next[i] = resolved;
    }
  }
  return next ?? value;
}

export { resolveStyle as __resolveStyle };

export function UnistylesProvider({ children }) {
  const themeRev = useSyncExternalStore(subscribeTheme, getThemeSnapshot, getThemeSnapshot);
  const bpRev = useSyncExternalStore(
    subscribeBreakpoint,
    getBreakpointSnapshot,
    getBreakpointSnapshot,
  );
  return React.createElement(
    ThemeRevisionContext.Provider,
    { value: themeRev },
    React.createElement(BreakpointRevisionContext.Provider, { value: bpRev }, children),
  );
}

export function useGpuiStyleSubscription(...sheets) {
  const flags = { theme: false, breakpoint: false };
  for (let i = 0; i < sheets.length; i += 1) {
    inspectStyleDeps(sheets[i], flags);
  }
  let rev = 0;
  if (flags.theme) rev += use(ThemeRevisionContext) ?? 0;
  if (flags.breakpoint) rev += (use(BreakpointRevisionContext) ?? 0) * 1048576;
  return rev;
}

export { useGpuiStyleSubscription as __useStyleSubscription };

export function getUnistylesStats() {
  return {
    themeListeners: themeListeners.size,
    breakpointListeners: breakpointListeners.size,
    totalListeners: themeListeners.size + breakpointListeners.size,
    themeRevision,
    breakpointRevision,
    themeName,
    breakpoint: activeBreakpoint,
  };
}

export const UnistylesRuntime = {
  get themeName() {
    return themeName;
  },
  get breakpoint() {
    return activeBreakpoint;
  },
  get colorScheme() {
    return currentColorScheme;
  },
  getTheme: theme,
  setTheme(name) {
    if (!themes[name]) throw new Error(`Unknown GPUI theme: ${name}`);
    if (themeName !== name) {
      themeName = name;
      emitTheme();
    }
  },
  updateTheme(name, update) {
    themes[name] = update(themes[name]);
    themeVersions[name] = (themeVersions[name] ?? 0) + 1;
    if (name === themeName) emitTheme();
  },
  setAdaptiveThemes(value) {
    adaptive = value;
    if (value && themes[currentColorScheme] && themeName !== currentColorScheme) {
      themeName = currentColorScheme;
      emitTheme();
    }
  },
};

export const StyleSheet = {
  ...Native.StyleSheet,
  configure(config) {
    themes = config.themes;
    for (const name of Object.keys(themes)) {
      themeVersions[name] = (themeVersions[name] ?? 0) + 1;
    }
    breakpoints = config.breakpoints ?? {};
    sortedBreakpoints = Object.entries(breakpoints).sort((a, b) => a[1] - b[1]);
    activeBreakpoint = resolveBreakpoint(Native.Dimensions.get("window").width);
    adaptive = config.settings?.adaptiveThemes ?? false;
    themeName =
      config.settings?.initialTheme ?? (adaptive ? currentColorScheme : Object.keys(themes)[0]);
    configured = true;
    emitTheme();
    emitBreakpoint();
  },
  create(factory) {
    const isFactory = typeof factory === "function";
    const usesTheme = isFactory && factory.length > 0;
    const readsRuntime = isFactory && factory.length >= 2;
    const depState = {
      theme: usesTheme,
      usesBreakpoint: !configured,
    };
    const sheetDeps = {
      get theme() {
        return usesTheme;
      },
      get breakpoint() {
        return depState.usesBreakpoint;
      },
    };

    let cachedThemeName = UNSET;
    let cachedThemeVersion = -1;
    let cachedBreakpoint = UNSET;
    let cachedColorScheme = UNSET;
    let cachedConfigured = false;
    let cachedResolved = null;

    const evaluate = () => {
      const curThemeVersion = getThemeVersion(themeName);
      const curBreakpoint = activeBreakpoint;
      if (
        cachedResolved !== null &&
        cachedConfigured === configured &&
        (!usesTheme ||
          (cachedThemeName === themeName &&
            cachedThemeVersion === curThemeVersion &&
            (!readsRuntime || cachedColorScheme === currentColorScheme))) &&
        (!depState.usesBreakpoint || cachedBreakpoint === curBreakpoint)
      ) {
        return cachedResolved;
      }

      const rtTracker = readsRuntime ? depState : null;
      const raw = isFactory ? factory(theme(), runtime(rtTracker)) : factory;
      const width = Native.Dimensions.get("window").width;
      const resolved = Object.create(null);
      const keys = Object.keys(raw);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        const value = raw[key];
        const resolveKeyFn = () => evaluate()[key];
        resolved[key] =
          typeof value === "function"
            ? wrapDynamicStyleFn(value, width, depState, resolveKeyFn, sheetDeps)
            : tagResolvedStyle(resolveResponsive(value, width, depState), resolveKeyFn, sheetDeps);
      }

      cachedThemeName = themeName;
      cachedThemeVersion = curThemeVersion;
      cachedBreakpoint = curBreakpoint;
      cachedColorScheme = currentColorScheme;
      cachedConfigured = configured;
      cachedResolved = resolved;
      return resolved;
    };

    const initial = evaluate();
    const sheet = {};
    Object.defineProperty(sheet, SHEET_DEPS, { value: sheetDeps });
    const keys = Object.keys(initial);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      Object.defineProperty(sheet, key, {
        enumerable: true,
        get() {
          return evaluate()[key];
        },
      });
    }
    return sheet;
  },
};

// Existing consumers retain this API; new app code should use style factories.
export function useUnistyles() {
  use(ThemeRevisionContext);
  use(BreakpointRevisionContext);
  return { theme: theme(), rt: runtime() };
}

export function withUnistyles(Component, mappings) {
  const Wrapped = forwardRef(function GpuiThemed(props, ref) {
    use(ThemeRevisionContext);
    use(BreakpointRevisionContext);
    const { uniProps, ...rest } = props;
    const t = theme();
    const rt = runtime();
    const mapped = mappings ? mappings(t, rt) : undefined;
    const uni = uniProps ? uniProps(t, rt) : undefined;
    const merged = { ...mapped, ...uni, ...rest, ref };
    if (merged.style) merged.style = resolveStyle(merged.style);
    if (merged.contentContainerStyle) {
      merged.contentContainerStyle = resolveStyle(merged.contentContainerStyle);
    }
    return React.createElement(Component, merged);
  });
  return Wrapped;
}

export const createUnistylesElement = withUnistyles;
