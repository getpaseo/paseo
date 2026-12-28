import React, { createContext, use, useSyncExternalStore } from "react";
import * as Native from "react-native";

// GPUI has Fabric but no Nitro/Unistyles shadow-tree bindings. StyleSheet.create
// caches resolved styles per (themeName, themeVersion, breakpoint), Dimensions
// emits only on breakpoint transitions, and <UnistylesProvider> drives updates
// through React Context so mounted primitives register 0 module listeners.
const RESOLVE_STYLE = Symbol("paseo.gpui.resolveStyle");
const SHEET_DEPS = Symbol("paseo.gpui.sheetDeps");
const UNSET = Symbol("paseo.gpui.unset");
const MAX_DYNAMIC_STYLE_CACHE = 64;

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

function resolveBreakpoint(width) {
  for (let i = sortedBreakpoints.length - 1; i >= 0; i -= 1) {
    if (sortedBreakpoints[i][1] <= width) return sortedBreakpoints[i][0];
  }
  return undefined;
}

const emitTheme = () => {
  themeRevision += 1;
  for (const listener of themeListeners) listener();
};
const emitBreakpoint = () => {
  breakpointRevision += 1;
  for (const listener of breakpointListeners) listener();
};
const subscribeSet = (set) => (listener) => (set.add(listener), () => set.delete(listener));
const subscribeTheme = subscribeSet(themeListeners);
const subscribeBreakpoint = subscribeSet(breakpointListeners);
const subscribeAll = (listener) => {
  themeListeners.add(listener);
  breakpointListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
    breakpointListeners.delete(listener);
  };
};
const getThemeSnapshot = () => themeRevision;
const getBreakpointSnapshot = () => breakpointRevision;
const getAllSnapshot = () => themeRevision + breakpointRevision * 1048576;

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
  const next = resolveBreakpoint(window?.width ?? Native.Dimensions.get("window").width);
  if (next !== activeBreakpoint) {
    activeBreakpoint = next;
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

function resolveResponsive(value, width, depState) {
  if (Array.isArray(value)) {
    let next = null;
    for (let i = 0; i < value.length; i += 1) {
      const resolved = resolveResponsive(value[i], width, depState);
      if (resolved !== value[i]) (next ??= value.slice())[i] = resolved;
    }
    return next ?? value;
  }
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    return value;
  }
  const keys = Object.keys(value);
  if (keys.length > 0 && keys.every((k) => k in breakpoints)) {
    if (depState) depState.usesBreakpoint = true;
    let bestKey;
    let bestMin = -Infinity;
    for (const key of keys) {
      const min = breakpoints[key];
      if (min <= width && min >= bestMin) {
        bestMin = min;
        bestKey = key;
      }
    }
    return bestKey === undefined ? undefined : resolveResponsive(value[bestKey], width, depState);
  }
  let next = null;
  for (const key of keys) {
    const resolved = resolveResponsive(value[key], width, depState);
    if (resolved !== value[key]) (next ??= { ...value })[key] = resolved;
  }
  return next ?? value;
}

function tagResolvedStyle(styleObj, resolveLatest, sheetDeps) {
  if (!styleObj || typeof styleObj !== "object" || Array.isArray(styleObj)) return styleObj;
  if (Object.prototype.hasOwnProperty.call(styleObj, RESOLVE_STYLE)) return styleObj;
  const target = Object.isExtensible(styleObj) ? styleObj : { ...styleObj };
  Object.defineProperty(target, RESOLVE_STYLE, { value: resolveLatest });
  Object.defineProperty(target, SHEET_DEPS, { value: sheetDeps });
  return target;
}

function cacheKeyForArgs(args) {
  if (args.length === 0) return "__0";
  if (args.length > 2) return null;
  for (const arg of args) {
    const t = typeof arg;
    if (arg !== null && t !== "string" && t !== "number" && t !== "boolean" && t !== "undefined") {
      return null;
    }
  }
  return args.length === 1
    ? `${typeof args[0]}:${String(args[0])}`
    : `${typeof args[0]}:${String(args[0])}\u0000${typeof args[1]}:${String(args[1])}`;
}

function wrapDynamicStyleFn(fn, width, depState, resolveKeyFn, sheetDeps) {
  const callCache = new Map();
  return (...args) => {
    const key = cacheKeyForArgs(args);
    if (key !== null && callCache.has(key)) return callCache.get(key);
    const resolved = tagResolvedStyle(
      resolveResponsive(fn(...args), width, depState),
      () => resolveKeyFn()(...args),
      sheetDeps,
    );
    if (key !== null && callCache.size < MAX_DYNAMIC_STYLE_CACHE) callCache.set(key, resolved);
    return resolved;
  };
}

function inspectStyle(value, flags) {
  if (!value) return false;
  if (typeof value === "function") return (flags.theme = flags.breakpoint = true);
  if (typeof value !== "object") return false;
  const deps = value[SHEET_DEPS];
  if (deps) {
    if (deps.theme) flags.theme = true;
    if (deps.breakpoint) flags.breakpoint = true;
    return Boolean(value[RESOLVE_STYLE]);
  }
  if (!Array.isArray(value)) return false;
  let hasHandle = false;
  for (let i = 0; i < value.length; i += 1) {
    if (inspectStyle(value[i], flags)) hasHandle = true;
  }
  return hasHandle;
}

export function resolveStyle(value) {
  if (!value || typeof value !== "object") return value;
  if (value[RESOLVE_STYLE]) return value[RESOLVE_STYLE]();
  if (!Array.isArray(value)) return value;
  let next = null;
  for (let i = 0; i < value.length; i += 1) {
    const resolved = resolveStyle(value[i]);
    if (resolved !== value[i]) (next ??= value.slice())[i] = resolved;
  }
  return next ?? value;
}

function resolvePropStyle(value) {
  if (typeof value === "function") return (...args) => resolveStyle(value(...args));
  return value ? resolveStyle(value) : value;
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
  // For values read from a stylesheet outside a mounted primitive's `style`.
  addChangeListener: subscribeTheme,
  configure(config) {
    themes = config.themes;
    for (const name of Object.keys(themes)) themeVersions[name] = (themeVersions[name] ?? 0) + 1;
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
    const depState = { theme: usesTheme, usesBreakpoint: false, rtUsesBreakpoint: false };
    const sheetDeps = {
      get theme() {
        return usesTheme;
      },
      get breakpoint() {
        return depState.usesBreakpoint || !configured;
      },
    };
    const keyStaticDeps = {
      get theme() {
        return usesTheme;
      },
      get breakpoint() {
        return depState.rtUsesBreakpoint || !configured;
      },
    };
    let cachedThemeName = UNSET;
    let cachedThemeVersion = -1;
    let cachedBreakpoint = UNSET;
    let cachedColorScheme = UNSET;
    let cachedConfigured = false;
    let cachedResolved = null;

    const evaluate = () => {
      const curThemeVersion = themeVersions[themeName] ?? 0;
      if (
        cachedResolved !== null &&
        cachedConfigured === configured &&
        (!usesTheme ||
          (cachedThemeName === themeName &&
            cachedThemeVersion === curThemeVersion &&
            (!readsRuntime || cachedColorScheme === currentColorScheme))) &&
        (!depState.usesBreakpoint || cachedBreakpoint === activeBreakpoint)
      ) {
        return cachedResolved;
      }
      const rtTracker = readsRuntime
        ? {
            set usesBreakpoint(v) {
              if (v) depState.rtUsesBreakpoint = depState.usesBreakpoint = true;
            },
          }
        : null;
      const raw = isFactory ? factory(theme(), runtime(rtTracker)) : factory;
      const width = Native.Dimensions.get("window").width;
      const resolved = Object.create(null);
      for (const key of Object.keys(raw)) {
        const value = raw[key];
        const resolveKeyFn = () => evaluate()[key];
        if (typeof value === "function") {
          resolved[key] = wrapDynamicStyleFn(value, width, depState, resolveKeyFn, sheetDeps);
        } else {
          const entryTracker = { usesBreakpoint: false };
          const item = resolveResponsive(value, width, entryTracker);
          if (entryTracker.usesBreakpoint) depState.usesBreakpoint = true;
          resolved[key] =
            usesTheme || entryTracker.usesBreakpoint || !configured
              ? tagResolvedStyle(
                  item,
                  resolveKeyFn,
                  entryTracker.usesBreakpoint ? sheetDeps : keyStaticDeps,
                )
              : item;
        }
      }
      cachedThemeName = themeName;
      cachedThemeVersion = curThemeVersion;
      cachedBreakpoint = activeBreakpoint;
      cachedColorScheme = currentColorScheme;
      cachedConfigured = configured;
      cachedResolved = resolved;
      return resolved;
    };

    const initial = evaluate();
    const sheet = {};
    for (const key of Object.keys(initial)) {
      Object.defineProperty(sheet, key, { enumerable: true, get: () => evaluate()[key] });
    }
    return sheet;
  },
};

// Existing consumers retain this API; new app code should use style factories.
export function useUnistyles() {
  const themeRev = use(ThemeRevisionContext);
  const bpRev = use(BreakpointRevisionContext);
  if (themeRev === null || bpRev === null) {
    // Fallback for standalone renders outside <UnistylesProvider>.
    // oxlint-disable-next-line react-hooks/rules-of-hooks
    useSyncExternalStore(subscribeAll, getAllSnapshot, getAllSnapshot);
  }
  return { theme: theme(), rt: runtime() };
}

function renderThemed(Component, mappings, props) {
  const { uniProps, ...rest } = props;
  const t = theme();
  const rt = runtime();
  const merged = {
    ...(mappings ? mappings(t, rt) : undefined),
    ...(uniProps ? uniProps(t, rt) : undefined),
    ...rest,
  };
  if (merged.style) merged.style = resolvePropStyle(merged.style);
  if (merged.contentContainerStyle) {
    merged.contentContainerStyle = resolvePropStyle(merged.contentContainerStyle);
  }
  return React.createElement(Component, merged);
}

function GpuiThemedFallback({ Component, mappings, componentProps }) {
  useSyncExternalStore(subscribeAll, getAllSnapshot, getAllSnapshot);
  return renderThemed(Component, mappings, componentProps);
}

const SKIPPED_STATIC_KEYS = new Set([
  "$$typeof",
  "render",
  "contextType",
  "propTypes",
  "defaultProps",
  "displayName",
  "length",
  "name",
  "prototype",
  "arguments",
  "caller",
]);

function copyComponentStatics(Component, wrapper) {
  if (!Component || (typeof Component !== "object" && typeof Component !== "function")) {
    return wrapper;
  }
  for (const key of Object.getOwnPropertyNames(Component)) {
    if (SKIPPED_STATIC_KEYS.has(key)) continue;
    const descriptor = Object.getOwnPropertyDescriptor(Component, key);
    if (descriptor) Object.defineProperty(wrapper, key, descriptor);
  }
  if (typeof Component.displayName === "string" && Component.displayName.length > 0) {
    wrapper.displayName = Component.displayName;
  }
  return wrapper;
}

export function withUnistyles(Component, mappings) {
  function GpuiThemed(props) {
    if (!mappings && !("uniProps" in props)) {
      const flags = { theme: false, breakpoint: false };
      const hasStyle = inspectStyle(props.style, flags);
      const hasContentStyle = inspectStyle(props.contentContainerStyle, flags);
      if (!hasStyle && !hasContentStyle) return React.createElement(Component, props);

      const themeRev = flags.theme ? use(ThemeRevisionContext) : 0;
      const bpRev = flags.breakpoint ? use(BreakpointRevisionContext) : 0;
      if (themeRev === null || bpRev === null) {
        return React.createElement(GpuiThemedFallback, {
          Component,
          mappings,
          componentProps: props,
        });
      }
      const nextStyle = resolvePropStyle(props.style);
      const nextContentStyle = resolvePropStyle(props.contentContainerStyle);
      if (nextStyle === props.style && nextContentStyle === props.contentContainerStyle) {
        return React.createElement(Component, props);
      }
      const nextProps = { ...props };
      if (nextStyle !== props.style) nextProps.style = nextStyle;
      if (nextContentStyle !== props.contentContainerStyle) {
        nextProps.contentContainerStyle = nextContentStyle;
      }
      return React.createElement(Component, nextProps);
    }

    const themeRev = use(ThemeRevisionContext);
    const bpRev = use(BreakpointRevisionContext);
    if (themeRev === null || bpRev === null) {
      return React.createElement(GpuiThemedFallback, {
        Component,
        mappings,
        componentProps: props,
      });
    }
    return renderThemed(Component, mappings, props);
  }

  return copyComponentStatics(Component, GpuiThemed);
}

export const createUnistylesElement = withUnistyles;
