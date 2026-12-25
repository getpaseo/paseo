import * as pluginSharedRuntime from "@getpaseo/plugin";
import * as zod from "zod";

const { CONTRIBUTION_ID, assertContributionId, findSvgIconProblem } = pluginSharedRuntime;

const BARE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/;
const PANEL_LOCATIONS = new Set(["workspace", "explorer"]);
const TIMELINE_ITEM_TYPES = new Set([
  "user_message",
  "assistant_message",
  "reasoning",
  "tool_call",
  "todo",
  "notification",
  "error",
  "compaction",
]);
const ACTION_FORBIDDEN_FIELDS = ["onSelect", "title", "icon", "context"] as const;
const REACT_MEMO_TYPE = Symbol.for("react.memo");
const REACT_FORWARD_REF_TYPE = Symbol.for("react.forward_ref");
const REACT_FRAGMENT_TYPE = Symbol.for("react.fragment");
const REACT_ELEMENT_TYPE = Symbol.for("react.transitional.element");
const REACT_CONTEXT_TYPE = Symbol.for("react.context");
const REACT_LAZY_TYPE = Symbol.for("react.lazy");
const NativeFunction = globalThis.Function;

type CleanupFn = () => unknown;
type SidebarSection = "header" | "footer";

interface SmokeTimerHandle {
  ref(): SmokeTimerHandle;
  unref(): SmokeTimerHandle;
  refresh(): SmokeTimerHandle;
  hasRef(): boolean;
  [Symbol.toPrimitive](): number;
}

interface GlobalEnvironment {
  proxy: typeof globalThis;
  setTimeout: (callback: unknown, delay?: unknown, ...args: unknown[]) => SmokeTimerHandle;
  clearTimeout: (handle?: unknown) => void;
  setInterval: (callback: unknown, delay?: unknown, ...args: unknown[]) => SmokeTimerHandle;
  clearInterval: (handle?: unknown) => void;
  setImmediate: (callback: unknown, ...args: unknown[]) => SmokeTimerHandle;
  clearImmediate: (handle?: unknown) => void;
  queueMicrotask: (callback: unknown) => void;
  Promise: PromiseConstructor;
  fetch: (...args: unknown[]) => unknown;
  process: Readonly<{
    env: Readonly<Record<string, never>>;
    platform: "browser";
    nextTick: () => undefined;
    exit: () => undefined;
  }>;
  devFlag: false;
}

const activeSmokeSources = new Set<string>();
let smokeRunCounter = 0;

function trackSmokeSource(sourceUrl: string): void {
  if (activeSmokeSources.size === 0) {
    process.on("unhandledRejection", safeNoop);
  }
  activeSmokeSources.add(sourceUrl);
}

function releaseSmokeSource(sourceUrl: string): void {
  const handle = globalThis.setImmediate(() => {
    activeSmokeSources.delete(sourceUrl);
    if (activeSmokeSources.size === 0) {
      process.off("unhandledRejection", safeNoop);
    }
  });
  handle.unref();
}

function createSmokePromise(): PromiseConstructor {
  const NativePromise = globalThis.Promise;
  let observing = false;
  class SmokePromise<T> extends NativePromise<T> {
    constructor(
      executor: (
        resolve: (value: T | PromiseLike<T>) => void,
        reject: (reason?: unknown) => void,
      ) => void,
    ) {
      super(executor);
      if (!observing) {
        observing = true;
        try {
          NativePromise.prototype.then.call(this, undefined, safeNoop);
        } finally {
          observing = false;
        }
      }
    }
  }
  return SmokePromise;
}

function createNamespaceProxy(
  target: Record<PropertyKey, unknown>,
  fallback: (prop: PropertyKey) => unknown,
): unknown {
  let proxy: unknown;
  Object.defineProperty(target, "default", {
    enumerable: true,
    configurable: true,
    get: () => proxy,
  });
  proxy = new Proxy(target, {
    get(obj, prop, receiver) {
      if (prop === "__esModule") return true;
      if (Reflect.has(obj, prop)) return Reflect.get(obj, prop, receiver);
      return fallback(prop);
    },
  });
  return proxy;
}

function safeNoop(): undefined {
  return undefined;
}

function emptyIterator(): Iterator<never> {
  return [][Symbol.iterator]();
}

function emptyAsyncIterator(): AsyncIterator<never> {
  return {
    async next() {
      return { done: true, value: undefined };
    },
  };
}

function createSafeProxy(): unknown {
  function safeStub(): undefined {
    return undefined;
  }
  const proxy: unknown = new Proxy(safeStub, {
    get(_target, prop) {
      if (prop === Symbol.toPrimitive) return () => "";
      if (prop === Symbol.iterator) return emptyIterator;
      if (prop === Symbol.asyncIterator) return emptyAsyncIterator;
      if (prop === Symbol.toStringTag) return "PluginSmokeProxy";
      if (prop === "then" || prop === "catch" || prop === "finally") return () => proxy;
      if (prop === "toString" || prop === "valueOf") return () => "";
      if (prop === "length") return 0;
      return proxy;
    },
    apply() {
      return proxy;
    },
    construct() {
      return proxy as object;
    },
    set() {
      return true;
    },
    has() {
      return true;
    },
  });
  return proxy;
}

const safeProxy = createSafeProxy();

function createComponentStub(name: string): (...args: unknown[]) => null {
  const children = new Map<string, (...args: unknown[]) => null>();
  function StubComponent(): null {
    return null;
  }
  return new Proxy(StubComponent, {
    get(target, prop, receiver) {
      if (prop === "$$typeof") return undefined;
      if (prop === "displayName" || prop === "name") return name;
      if (prop === Symbol.toPrimitive) return () => name;
      if (
        typeof prop === "symbol" ||
        prop === "length" ||
        prop === "prototype" ||
        prop === "call" ||
        prop === "apply" ||
        prop === "bind"
      ) {
        return Reflect.get(target, prop, receiver);
      }
      const key = String(prop);
      const existing = children.get(key);
      if (existing) return existing;
      const nested = createComponentStub(`${name}.${key}`);
      children.set(key, nested);
      return nested;
    },
  });
}

function createInertGlobalEnvironment(): GlobalEnvironment {
  let nextTimerId = 1;
  function makeTimerHandle(): SmokeTimerHandle {
    const id = nextTimerId++;
    const handle: SmokeTimerHandle = {
      ref: () => handle,
      unref: () => handle,
      refresh: () => handle,
      hasRef: () => false,
      [Symbol.toPrimitive]: () => id,
    };
    return handle;
  }
  const timerSetTimeout = () => makeTimerHandle();
  const timerSetInterval = () => makeTimerHandle();
  const timerSetImmediate = () => makeTimerHandle();
  const timerClear = safeNoop;
  const smokePromise = createSmokePromise();
  const smokeFetch = () => safeProxy;
  const smokeProcess = Object.freeze({
    env: Object.freeze({}),
    platform: "browser" as const,
    nextTick: safeNoop,
    exit: safeNoop,
  });
  const devFlag = false;
  const localValues = new Map<PropertyKey, unknown>([
    ["setTimeout", timerSetTimeout],
    ["clearTimeout", timerClear],
    ["setInterval", timerSetInterval],
    ["clearInterval", timerClear],
    ["setImmediate", timerSetImmediate],
    ["clearImmediate", timerClear],
    ["queueMicrotask", safeNoop],
    ["Promise", smokePromise],
    ["fetch", smokeFetch],
    ["process", smokeProcess],
    ["__DEV__", devFlag],
  ]);

  const proxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "globalThis" || prop === "global") return proxy;
        if (localValues.has(prop)) return localValues.get(prop);
        return Reflect.get(globalThis, prop);
      },
      set(_target, prop, value) {
        localValues.set(prop, value);
        return true;
      },
      defineProperty(_target, prop, descriptor) {
        if ("value" in descriptor) {
          localValues.set(prop, descriptor.value);
        } else {
          localValues.set(prop, undefined);
        }
        return true;
      },
      deleteProperty(_target, prop) {
        return localValues.delete(prop);
      },
      has(_target, prop) {
        return localValues.has(prop) || Reflect.has(globalThis, prop);
      },
    },
  ) as typeof globalThis;

  return {
    proxy,
    setTimeout: timerSetTimeout,
    clearTimeout: timerClear,
    setInterval: timerSetInterval,
    clearInterval: timerClear,
    setImmediate: timerSetImmediate,
    clearImmediate: timerClear,
    queueMicrotask: safeNoop,
    Promise: smokePromise,
    fetch: smokeFetch,
    process: smokeProcess,
    devFlag,
  };
}

function createReactElement(type: unknown, props: unknown, key?: unknown): unknown {
  return {
    $$typeof: REACT_ELEMENT_TYPE,
    type,
    key: key ?? null,
    ref: null,
    props: props ?? {},
  };
}

function createReactShim(): unknown {
  class StubComponentClass {
    props: unknown;
    state: unknown = null;
    constructor(props: unknown) {
      this.props = props;
    }
    setState(): undefined {
      return undefined;
    }
    forceUpdate(): undefined {
      return undefined;
    }
    render(): null {
      return null;
    }
  }
  const target: Record<PropertyKey, unknown> = {
    version: "19.2.3",
    Fragment: REACT_FRAGMENT_TYPE,
    StrictMode: REACT_FRAGMENT_TYPE,
    Suspense: REACT_FRAGMENT_TYPE,
    Component: StubComponentClass,
    PureComponent: StubComponentClass,
    createElement: createReactElement,
    cloneElement: (element: unknown) => element,
    isValidElement: (value: unknown) =>
      typeof value === "object" &&
      value !== null &&
      Reflect.get(value, "$$typeof") === REACT_ELEMENT_TYPE,
    createRef: () => ({ current: null }),
    createContext: (defaultValue: unknown) => ({
      $$typeof: REACT_CONTEXT_TYPE,
      _currentValue: defaultValue,
      Provider: createComponentStub("Context.Provider"),
      Consumer: createComponentStub("Context.Consumer"),
    }),
    forwardRef: (render: unknown) => ({ $$typeof: REACT_FORWARD_REF_TYPE, render }),
    memo: (type: unknown, compare?: unknown) => ({
      $$typeof: REACT_MEMO_TYPE,
      type,
      compare: compare ?? null,
    }),
    lazy: (ctor: unknown) => ({ $$typeof: REACT_LAZY_TYPE, _payload: ctor }),
    Children: {
      map: (children: unknown, fn: (child: unknown, index: number) => unknown) =>
        Array.isArray(children) ? children.map(fn) : [],
      forEach: safeNoop,
      count: (children: unknown) => (Array.isArray(children) ? children.length : 0),
      only: (children: unknown) => children,
      toArray: (children: unknown) => (Array.isArray(children) ? children : []),
    },
    useState: (initial: unknown) => [
      typeof initial === "function" ? (initial as () => unknown)() : initial,
      safeNoop,
    ],
    useReducer: (_reducer: unknown, initialArg: unknown, init?: (arg: unknown) => unknown) => [
      init ? init(initialArg) : initialArg,
      safeNoop,
    ],
    useRef: (initial: unknown) => ({ current: initial }),
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (fn: unknown) => fn,
    useEffect: safeNoop,
    useLayoutEffect: safeNoop,
    useInsertionEffect: safeNoop,
    useImperativeHandle: safeNoop,
    useContext: (context: unknown) =>
      typeof context === "object" && context !== null
        ? Reflect.get(context, "_currentValue")
        : undefined,
    useId: () => ":smoke:",
    useTransition: () => [false, (fn: () => void) => fn()],
    useDeferredValue: (value: unknown) => value,
    useDebugValue: safeNoop,
    useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
    startTransition: (fn: () => void) => fn(),
  };
  return createNamespaceProxy(target, () => safeProxy);
}

const RN_COMPONENT_NAMES = [
  "View",
  "Text",
  "Pressable",
  "ScrollView",
  "FlatList",
  "SectionList",
  "TextInput",
  "Image",
  "ImageBackground",
  "TouchableOpacity",
  "TouchableHighlight",
  "TouchableWithoutFeedback",
  "ActivityIndicator",
  "Switch",
  "Modal",
  "SafeAreaView",
  "KeyboardAvoidingView",
  "RefreshControl",
  "StatusBar",
  "Button",
] as const;

function createReactNativeShim(): unknown {
  class AnimatedValue {
    value: unknown;
    constructor(value: unknown) {
      this.value = value;
    }
    setValue(next: unknown): void {
      this.value = next;
    }
    interpolate(): unknown {
      return safeProxy;
    }
  }
  const target: Record<PropertyKey, unknown> = {
    StyleSheet: {
      create: <T>(styles: T): T => styles,
      flatten: () => ({}),
      absoluteFill: {},
      absoluteFillObject: {},
      hairlineWidth: 1,
    },
    Platform: {
      OS: "ios",
      Version: "18.0",
      isPad: false,
      isTV: false,
      isTesting: true,
      select(options: Record<string, unknown>) {
        if ("ios" in options) return options.ios;
        if ("native" in options) return options.native;
        return options.default;
      },
    },
    Dimensions: {
      get: () => ({ width: 390, height: 844, scale: 2, fontScale: 1 }),
      addEventListener: () => ({ remove: safeNoop }),
    },
    PixelRatio: {
      get: () => 2,
      getFontScale: () => 1,
      roundToNearestPixel: (size: number) => size,
    },
    Animated: {
      Value: AnimatedValue,
      View: createComponentStub("Animated.View"),
      Text: createComponentStub("Animated.Text"),
      Image: createComponentStub("Animated.Image"),
      ScrollView: createComponentStub("Animated.ScrollView"),
      createAnimatedComponent: (component: unknown) => component,
      timing: () => ({ start: safeNoop, stop: safeNoop, reset: safeNoop }),
      spring: () => ({ start: safeNoop, stop: safeNoop, reset: safeNoop }),
      sequence: () => ({ start: safeNoop, stop: safeNoop, reset: safeNoop }),
      parallel: () => ({ start: safeNoop, stop: safeNoop, reset: safeNoop }),
      loop: () => ({ start: safeNoop, stop: safeNoop, reset: safeNoop }),
    },
    Appearance: {
      getColorScheme: () => "dark",
      addChangeListener: () => ({ remove: safeNoop }),
    },
    Linking: {
      openURL: () => Promise.resolve(),
      canOpenURL: () => Promise.resolve(true),
      addEventListener: () => ({ remove: safeNoop }),
    },
    AppState: {
      currentState: "active",
      addEventListener: () => ({ remove: safeNoop }),
    },
    Keyboard: {
      dismiss: safeNoop,
      addListener: () => ({ remove: safeNoop }),
    },
    Alert: { alert: safeNoop },
    Share: { share: () => Promise.resolve({ action: "dismissedAction" }) },
    LayoutAnimation: {
      configureNext: safeNoop,
      Presets: { easeInEaseOut: {}, linear: {}, spring: {} },
    },
    Easing: safeProxy,
    I18nManager: { isRTL: false },
    NativeModules: safeProxy,
    PanResponder: {
      create: () => ({ panHandlers: {} }),
    },
  };
  for (const name of RN_COMPONENT_NAMES) {
    target[name] = createComponentStub(name);
  }
  return createNamespaceProxy(target, (prop) =>
    typeof prop === "string" ? createComponentStub(prop) : safeProxy,
  );
}

function createPluginClientShim(smokePluginMessages: WeakSet<object>): unknown {
  class PluginFileConflictError extends Error {
    constructor(message = "The file changed on disk.") {
      super(message);
      this.name = "PluginFileConflictError";
    }
  }
  class PluginFileDeletedError extends Error {
    constructor(message = "The file was deleted.") {
      super(message);
      this.name = "PluginFileDeletedError";
    }
  }
  class PluginWorkspaceUnavailableError extends Error {
    constructor(message = "The workspace is not available on this client.") {
      super(message);
      this.name = "PluginWorkspaceUnavailableError";
    }
  }
  const target: Record<PropertyKey, unknown> = {
    defineTranslations(definition: { resources?: unknown } | undefined) {
      return {
        resources: definition?.resources ?? {},
        message() {
          const token = Object.freeze({});
          smokePluginMessages.add(token);
          return token;
        },
      };
    },
    PluginFileConflictError,
    PluginFileDeletedError,
    PluginWorkspaceUnavailableError,
    useTranslation: () => ({ locale: "en", t: (_key: string) => "" }),
    usePaseo: () => safeProxy,
    useRpc: () => () => Promise.resolve(undefined),
    useSubscription: () => ({ status: "idle", events: [] }),
    useSettings: () => ({
      status: "loading",
      saving: false,
      saveError: null,
      save: () => Promise.resolve(false),
      reset: () => Promise.resolve(false),
      reload: () => Promise.resolve(),
    }),
    useAgent: () => null,
    useWorkspace: () => null,
    useProject: () => null,
    useTerminal: () => null,
    useWorkspaces: () => [],
    useAgents: () => [],
    useProjects: () => [],
    useTerminals: () => [],
    useComposer: () => safeProxy,
    useComposers: () => [],
    useNewWorkspace: () => safeProxy,
    useFileText: () => ({ status: "loading" }),
    useFileBytes: () => ({ status: "loading" }),
    useFileUrl: () => ({ status: "loading" }),
    useTabState: (_tab: unknown, _schema: unknown, initial: unknown) => [initial, safeNoop],
    useWorkspaceLayout: () => safeProxy,
    useActionScope: () => null,
    useActionHandler: safeNoop,
    useHosts: () => [],
    getPaseoClient: () => safeProxy,
    openExternalUrl: () => Promise.resolve(),
  };
  return createNamespaceProxy(target, () => safeProxy);
}

const UI_COMPONENT_NAMES = [
  "Icon",
  "ProviderIcon",
  "ProjectIcon",
  "Modal",
  "StreamedText",
  "Shortcut",
  "ScrollView",
  "FlatList",
  "TextInput",
  "SettingsGroup",
  "SettingsSection",
  "SettingsCard",
  "SettingsRow",
  "SettingsSwitch",
  "SettingsSelect",
  "SettingsInput",
  "SettingsAction",
  "ExternalLink",
  "SidebarRow",
  "SidebarFooterIcon",
  "SidebarSeparator",
  "WorkspaceRowBadge",
  "ComposerPill",
  "Loading",
  "DocumentFrame",
  "HtmlFrame",
  "Markdown",
  "AgentChat",
  "Toggle",
  "Select",
  "Action",
  "Combobox",
] as const;

function createPluginUiShim(includeLegacyRevealHook: boolean): unknown {
  const target: Record<PropertyKey, unknown> = {
    copyText: () => Promise.resolve(),
    useToast: () => ({ show: safeNoop, error: safeNoop }),
  };
  if (includeLegacyRevealHook) {
    target.useRevealedText = (text: string) => text;
  }
  for (const name of UI_COMPONENT_NAMES) {
    target[name] = createComponentStub(name);
  }
  return createNamespaceProxy(target, (prop) =>
    typeof prop === "string" ? createComponentStub(prop) : safeProxy,
  );
}

function createReactQueryShim(): unknown {
  const target: Record<PropertyKey, unknown> = {
    QueryClient: function QueryClient(): undefined {
      return undefined;
    },
    QueryClientProvider: createComponentStub("QueryClientProvider"),
    queryOptions: <T>(options: T): T => options,
    infiniteQueryOptions: <T>(options: T): T => options,
    mutationOptions: <T>(options: T): T => options,
    keepPreviousData: <T>(previous: T): T => previous,
  };
  return createNamespaceProxy(target, () => safeProxy);
}

function createRuntimeRequire(smokePluginMessages: WeakSet<object>) {
  const reactShim = createReactShim();
  const jsxRuntime = {
    Fragment: REACT_FRAGMENT_TYPE,
    jsx: createReactElement,
    jsxs: createReactElement,
    jsxDEV: createReactElement,
  };
  const reactNativeShim = createReactNativeShim();
  const pluginClientShim = createPluginClientShim(smokePluginMessages);
  const pluginUiShim = createPluginUiShim(false);
  const pluginLegacyRnShim = createPluginUiShim(true);
  const reactQueryShim = createReactQueryShim();

  return function runtimeRequire(name: string): unknown {
    // COMPAT(pluginReactNativeEntrypoint): added in v0.13.0, remove after 2027-04-20
    if (name === "@getpaseo/plugin/client/react-native") return pluginLegacyRnShim;
    if (name === "@getpaseo/plugin/client/ui") return pluginUiShim;
    if (name === "react") return reactShim;
    if (name === "react/jsx-runtime" || name === "react/jsx-dev-runtime") return jsxRuntime;
    if (name === "react-native") return reactNativeShim;
    if (name === "@getpaseo/plugin") return pluginSharedRuntime;
    if (name === "@getpaseo/plugin/client") return pluginClientShim;
    if (name === "@tanstack/react-query") return reactQueryShim;
    if (name === "zod") return zod;
    throw new Error(`Module "${name}" is not available in plugin client code`);
  };
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isComponentType(value: unknown): boolean {
  return (
    typeof value === "function" ||
    (typeof value === "object" && value !== null && "$$typeof" in value)
  );
}

function isSvgIcon(icon: unknown): icon is { svg: string } {
  return (
    typeof icon === "object" &&
    icon !== null &&
    !("$$typeof" in icon) &&
    typeof Reflect.get(icon, "svg") === "string"
  );
}

function requireBareId(value: unknown, label: string): string {
  const id = typeof value === "string" ? value.trim() : "";
  if (!BARE_ID.test(id)) {
    throw new Error(
      `Invalid ${label}: ${String(value)} (expected a lowercase id like "list.next")`,
    );
  }
  return id;
}

function validateSerializablePluginIcon(owner: string, icon: unknown): void {
  if (typeof icon === "string") {
    if (!icon.trim()) throw new Error(`${owner} has no icon`);
    return;
  }
  if (!isSvgIcon(icon)) {
    throw new Error(`${owner} has an invalid icon: expected a Lucide icon name or { svg }`);
  }
  const problem = findSvgIconProblem(icon.svg.trim());
  if (problem) throw new Error(`${owner} has an invalid icon: ${problem}`);
}

function validatePluginIcon(owner: string, icon: unknown): void {
  if (isComponentType(icon)) return;
  if (typeof icon !== "string" && !isSvgIcon(icon)) {
    throw new Error(
      `${owner} has an invalid icon: expected a Lucide icon name, { svg }, or a component`,
    );
  }
  validateSerializablePluginIcon(owner, icon);
}

function normalizePanelMinWidth(label: string, minWidth: unknown): void {
  if (minWidth === undefined) return;
  if (typeof minWidth !== "number" || !Number.isFinite(minWidth) || minWidth <= 0) {
    throw new Error(`${label} minWidth must be a positive finite number`);
  }
}

function hasSupportedPanelLocations(panelId: string, locations: unknown): boolean {
  if (locations === undefined) return true;
  if (!Array.isArray(locations) || locations.length === 0) {
    throw new Error(`Workspace panel ${panelId} must support at least one location`);
  }
  if (locations.some((location) => typeof location !== "string")) {
    throw new Error(`Workspace panel ${panelId} has invalid location`);
  }
  if (new Set(locations).size !== locations.length) {
    throw new Error(`Workspace panel ${panelId} has duplicate locations`);
  }
  return locations.some((location) => PANEL_LOCATIONS.has(location));
}

function isValidFileEntries(entries: unknown, extension: boolean): entries is string[] {
  return (
    Array.isArray(entries) &&
    entries.every(
      (entry) =>
        typeof entry === "string" &&
        entry.trim() === entry &&
        entry.length > 0 &&
        !/[\\/*?]/.test(entry) &&
        (!extension || !entry.includes(".")),
    )
  );
}

function hasSupportedFileSelector(panelId: string, files: unknown): boolean {
  if (!isObjectRecord(files) || Array.isArray(files)) {
    throw new Error(`File panel ${panelId} has invalid selector`);
  }
  const unknownKeys = Object.keys(files).filter(
    (key) => key !== "extensions" && key !== "filenames",
  );
  const rawExtensions = Reflect.get(files, "extensions");
  const rawFilenames = Reflect.get(files, "filenames");
  let extensions: string[];
  if (rawExtensions === undefined) {
    if (unknownKeys.length === 0) {
      throw new Error(`File panel ${panelId} has invalid selector`);
    }
    extensions = [];
  } else if (!isValidFileEntries(rawExtensions, true)) {
    throw new Error(`File panel ${panelId} has invalid selector`);
  } else {
    extensions = rawExtensions;
  }
  if (rawFilenames !== undefined && !isValidFileEntries(rawFilenames, false)) {
    throw new Error(`File panel ${panelId} has invalid selector`);
  }
  const filenames = Array.isArray(rawFilenames) ? rawFilenames : undefined;
  if (extensions.length === 0 && !filenames?.length) {
    if (unknownKeys.length > 0) return false;
    throw new Error(`File panel ${panelId} has invalid selector`);
  }
  return true;
}

function isSupportedContext(context: unknown, allowed: ReadonlySet<string>): boolean {
  return typeof context === "string" && allowed.has(context);
}

const GLOBAL_WORKSPACE_AGENT_CONTEXTS = new Set(["global", "workspace", "agent"]);
const WORKSPACE_AGENT_CONTEXTS = new Set(["workspace", "agent"]);

function createTrackRemover(release: () => void): CleanupFn {
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    release();
  };
}

function claimId(ids: Set<string>, id: string, duplicateMessage: string): CleanupFn {
  if (ids.has(id)) throw new Error(duplicateMessage);
  ids.add(id);
  return createTrackRemover(() => ids.delete(id));
}

function createSmokeClientContext(smokePluginMessages: WeakSet<object>): {
  context: unknown;
  verifyAfterSetup: () => void;
} {
  const surfaceIds = new Set<string>();
  const sidebarViewIds = new Set<string>();
  const settingsScreenIds = new Set<string>();
  const sidebarItemIds: Record<SidebarSection, Set<string>> = {
    header: new Set(),
    footer: new Set(),
  };
  const legacySidebarItems: Array<{ id: string; surface: string }> = [];
  const workspaceRowItemIds = new Set<string>();
  const filePanelIds = new Set<string>();
  const composerItemIds = new Set<string>();
  const composerPillItemIds = new Set<string>();
  const newWorkspaceItemIds = new Set<string>();
  const workspacePanelIds = new Set<string>();
  const commandCenterItemIds = new Set<string>();
  const actionIds = new Set<string>();
  const skippedActionIds = new Set<string>();
  const keybindingIds = new Set<string>();
  const clientSlashCommandNames = new Set<string>();
  const attachmentSourceIds = new Set<string>();
  const themeIds = new Set<string>();
  const chatFooterItemIds = new Set<string>();
  const timelineTransformerIds = new Set<string>();
  const timelineRendererIds = new Set<string>();

  function requirePluginText(text: unknown): unknown {
    if (typeof text === "string" && text.trim()) return text.trim();
    if (typeof text === "object" && text !== null && smokePluginMessages.has(text)) return text;
    throw new Error("Plugin label must be a non-empty string or a translation message");
  }

  function normalizePluginText(text: unknown): unknown {
    return typeof text === "string" ? text.trim() : requirePluginText(text);
  }

  function requireScreenTitle(screenId: string, title: unknown): void {
    if (typeof title === "function") return;
    try {
      requirePluginText(title);
      return;
    } catch {
      throw new Error(
        `Screen ${screenId} needs a title: a non-empty string or a function of params`,
      );
    }
  }

  function resolveRegisteredAction(
    value: unknown,
  ): { ok: true; action: string } | { ok: false; skipped: string } {
    const action = typeof value === "string" ? value.trim() : "";
    if (skippedActionIds.has(action)) return { ok: false, skipped: action };
    if (!actionIds.has(action)) {
      throw new Error(`Unknown action "${String(value)}": add it with client.addAction first`);
    }
    return { ok: true, action };
  }

  function addSidebarItem(
    section: SidebarSection,
    contribution: Record<string, unknown>,
  ): CleanupFn {
    const normalizedId = assertContributionId(
      contribution.id as string,
      `sidebar ${section} item id`,
    );
    const ids = sidebarItemIds[section];
    if (ids.has(normalizedId)) {
      throw new Error(`Duplicate sidebar ${section} item: ${normalizedId}`);
    }
    if (!normalizePluginText(contribution.title)) {
      throw new Error(`Sidebar item ${normalizedId} has no title`);
    }
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Sidebar item ${normalizedId} is not a component`);
    }
    return claimId(ids, normalizedId, `Duplicate sidebar ${section} item: ${normalizedId}`);
  }

  function registerPanel(contribution: Record<string, unknown>): CleanupFn {
    const normalizedId = assertContributionId(contribution.id as string, "workspace panel id");
    if (workspacePanelIds.has(normalizedId)) {
      throw new Error(`Duplicate workspace panel: ${normalizedId}`);
    }
    if (!normalizePluginText(contribution.title)) {
      throw new Error(`Workspace panel ${normalizedId} has no title`);
    }
    validatePluginIcon(`Workspace panel ${normalizedId}`, contribution.icon);
    if (typeof contribution.Component !== "function") {
      throw new Error(`Workspace panel ${normalizedId} is not a component`);
    }
    if (contribution.params !== undefined) {
      if (
        !isObjectRecord(contribution.params) ||
        typeof contribution.params.safeParse !== "function"
      ) {
        throw new Error(`Workspace panel ${normalizedId} has invalid params schema`);
      }
    }
    if (contribution.identity !== undefined && typeof contribution.identity !== "function") {
      throw new Error(`Workspace panel ${normalizedId} has invalid identity function`);
    }
    if (!hasSupportedPanelLocations(normalizedId, contribution.locations)) return safeNoop;
    normalizePanelMinWidth(`Workspace panel ${normalizedId}`, contribution.minWidth);
    return claimId(workspacePanelIds, normalizedId, `Duplicate workspace panel: ${normalizedId}`);
  }

  function registerScreen(contribution: unknown): CleanupFn {
    if (!isObjectRecord(contribution)) {
      throw new Error("addScreen takes { id, title, Component }");
    }
    const normalizedId = assertContributionId(contribution.id as string, "screen id");
    if (surfaceIds.has(normalizedId)) throw new Error(`Duplicate screen: ${normalizedId}`);
    requireScreenTitle(normalizedId, contribution.title);
    if (!isComponentType(contribution.Component)) {
      throw new Error(`Screen ${normalizedId} is not a component`);
    }
    return claimId(surfaceIds, normalizedId, `Duplicate screen: ${normalizedId}`);
  }

  function registerButton(contribution: unknown): { update: CleanupFn; remove: CleanupFn } {
    const rawId = isObjectRecord(contribution) ? Reflect.get(contribution, "id") : undefined;
    if (typeof rawId !== "string" || !CONTRIBUTION_ID.test(rawId)) {
      throw new Error(`Invalid plugin button id: ${String(rawId)}`);
    }
    return { update: safeNoop, remove: safeNoop };
  }

  const contextTarget: Record<PropertyKey, unknown> = {
    i18n: {
      locale: "en",
      t(_messages: unknown, key: unknown) {
        return typeof key === "string" && key.trim() ? key : "translated";
      },
    },
    addSettingsScreen(contribution: Record<string, unknown>) {
      const screenId = assertContributionId(contribution.id as string, "settings screen id");
      if (settingsScreenIds.has(screenId)) {
        throw new Error(`Duplicate settings screen: ${screenId}`);
      }
      if (!normalizePluginText(contribution.title)) {
        throw new Error(`Invalid settings screen: ${screenId}`);
      }
      validatePluginIcon(`Settings screen ${screenId}`, contribution.icon);
      return claimId(settingsScreenIds, screenId, `Duplicate settings screen: ${screenId}`);
    },
    addScreen: registerScreen,
    addComposerItem(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(contribution.id as string, "composer item id");
      if (composerItemIds.has(normalizedId)) {
        throw new Error(`Duplicate composer item: ${normalizedId}`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Composer item ${normalizedId} is not a component`);
      }
      return claimId(composerItemIds, normalizedId, `Duplicate composer item: ${normalizedId}`);
    },
    addComposerPillItem(contribution: Record<string, unknown>) {
      const itemId = assertContributionId(contribution.id as string, "composer pill item id");
      if (composerPillItemIds.has(itemId)) {
        throw new Error(`Duplicate composer pill item: ${itemId}`);
      }
      if (!normalizePluginText(contribution.title)) {
        throw new Error(`Composer pill item ${itemId} has no title`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Composer pill item ${itemId} is not a component`);
      }
      return claimId(composerPillItemIds, itemId, `Duplicate composer pill item: ${itemId}`);
    },
    addNewWorkspaceItem(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(contribution.id as string, "New workspace item id");
      if (newWorkspaceItemIds.has(normalizedId)) {
        throw new Error(`Duplicate New workspace item: ${normalizedId}`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`New workspace item ${normalizedId} is not a component`);
      }
      return claimId(
        newWorkspaceItemIds,
        normalizedId,
        `Duplicate New workspace item: ${normalizedId}`,
      );
    },
    addSidebarView(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(contribution.id as string, "sidebar view id");
      if (sidebarViewIds.has(normalizedId)) {
        throw new Error(`Duplicate sidebar view: ${normalizedId}`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Sidebar view ${normalizedId} is not a component`);
      }
      requirePluginText(contribution.title);
      return claimId(sidebarViewIds, normalizedId, `Duplicate sidebar view: ${normalizedId}`);
    },
    addSidebarHeaderItem(contribution: Record<string, unknown>) {
      return addSidebarItem("header", contribution);
    },
    addSidebarFooterIcon(contribution: Record<string, unknown>) {
      return addSidebarItem("footer", contribution);
    },
    addSidebarFooterItem(contribution: Record<string, unknown>) {
      return addSidebarItem("footer", contribution);
    },
    addWorkspaceRowBadgeItem(contribution: Record<string, unknown>) {
      const itemId = assertContributionId(contribution.id as string, "workspace row badge item id");
      if (workspaceRowItemIds.has(itemId)) {
        throw new Error(`Duplicate workspace row badge item: ${itemId}`);
      }
      if (!normalizePluginText(contribution.title)) {
        throw new Error(`Workspace row badge item ${itemId} has no title`);
      }
      validatePluginIcon(`Workspace row badge item ${itemId}`, contribution.icon);
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Workspace row badge item ${itemId} is not a component`);
      }
      return claimId(workspaceRowItemIds, itemId, `Duplicate workspace row badge item: ${itemId}`);
    },
    // COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
    addSurface(surfaceId: string, Component: unknown) {
      if (!isComponentType(Component)) throw new Error(`Screen ${surfaceId} is not a component`);
      return registerScreen({ id: surfaceId, title: surfaceId, Component });
    },
    // COMPAT(pluginSidebarAliases): added in v0.11.0, remove after 2027-03-29
    addSidebarItem(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(contribution.id as string, "sidebar item id");
      const title = normalizePluginText(contribution.title);
      validatePluginIcon(`Sidebar item ${normalizedId}`, contribution.icon);
      const surface = assertContributionId(contribution.surface as string, "sidebar surface id");
      const ids = sidebarItemIds.header;
      if (ids.has(normalizedId)) {
        throw new Error(`Duplicate sidebar header item: ${normalizedId}`);
      }
      if (!title) throw new Error(`Sidebar item ${normalizedId} has no title`);
      ids.add(normalizedId);
      const entry = { id: normalizedId, surface };
      legacySidebarItems.push(entry);
      return createTrackRemover(() => {
        ids.delete(normalizedId);
        const index = legacySidebarItems.indexOf(entry);
        if (index !== -1) legacySidebarItems.splice(index, 1);
      });
    },
    addFilePanel(contribution: Record<string, unknown>) {
      const panelId = assertContributionId(contribution.id as string, "file panel id");
      if (filePanelIds.has(panelId)) throw new Error(`Duplicate file panel: ${panelId}`);
      if (!normalizePluginText(contribution.title)) {
        throw new Error(`File panel ${panelId} has no title`);
      }
      validatePluginIcon(`File panel ${panelId}`, contribution.icon);
      if (!hasSupportedFileSelector(panelId, contribution.files)) return safeNoop;
      if (typeof contribution.Component !== "function") {
        throw new Error(`File panel ${panelId} is not a component`);
      }
      normalizePanelMinWidth(`File panel ${panelId}`, contribution.minWidth);
      return claimId(filePanelIds, panelId, `Duplicate file panel: ${panelId}`);
    },
    addAgentPanel: registerPanel,
    addWorkspacePanel(input: Record<string, unknown>) {
      if (input.context === "agent") return registerPanel(input);
      if (input.context !== undefined && input.context !== "workspace") {
        if (typeof input.context === "string") return safeNoop;
        throw new Error(`Workspace panel ${String(input.id)} has invalid context`);
      }
      return registerPanel(input);
    },
    addAction(contribution: Record<string, unknown>) {
      const actionId = requireBareId(contribution.id, "action id");
      if (actionIds.has(actionId) || skippedActionIds.has(actionId)) {
        throw new Error(`Duplicate action: ${actionId}`);
      }
      if (!normalizePluginText(contribution.title)) {
        throw new Error(`Action ${actionId} has no title`);
      }
      if (!isSupportedContext(contribution.context, GLOBAL_WORKSPACE_AGENT_CONTEXTS)) {
        if (typeof contribution.context === "string") {
          skippedActionIds.add(actionId);
          return createTrackRemover(() => skippedActionIds.delete(actionId));
        }
        throw new Error(`Action ${actionId} has invalid context`);
      }
      if (contribution.run !== undefined && typeof contribution.run !== "function") {
        throw new Error(`Action ${actionId} run must be a function`);
      }
      if (contribution.icon !== undefined) {
        validatePluginIcon(`Action ${actionId}`, contribution.icon);
      }
      return claimId(actionIds, actionId, `Duplicate action: ${actionId}`);
    },
    addKeybinding(contribution: Record<string, unknown>) {
      const resolvedAction = resolveRegisteredAction(contribution.action);
      if (!resolvedAction.ok) return safeNoop;
      const bindingId =
        contribution.id === undefined
          ? resolvedAction.action
          : requireBareId(contribution.id, "keybinding id");
      if (keybindingIds.has(bindingId)) {
        throw new Error(
          contribution.id === undefined
            ? `Keybinding for ${resolvedAction.action} needs its own id: the action's first keybinding already uses "${resolvedAction.action}"`
            : `Duplicate keybinding: ${bindingId}`,
        );
      }
      if (typeof contribution.combo !== "string" || !contribution.combo.trim()) {
        throw new Error(`Invalid combo for keybinding ${bindingId}: ${String(contribution.combo)}`);
      }
      if (contribution.when !== undefined) {
        if (!isObjectRecord(contribution.when) || Array.isArray(contribution.when)) {
          throw new Error(`Keybinding ${bindingId}: when supports only scope`);
        }
        const unknownKeys = Object.keys(contribution.when).filter((key) => key !== "scope");
        if (unknownKeys.length > 0) return safeNoop;
        const scope = Reflect.get(contribution.when, "scope");
        if (scope !== undefined) requireBareId(scope, `keybinding ${bindingId} scope`);
      }
      return claimId(keybindingIds, bindingId, `Duplicate keybinding: ${bindingId}`);
    },
    addCommandCenterItem(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(
        contribution.id as string,
        "Command Center item id",
      );
      if (commandCenterItemIds.has(normalizedId)) {
        throw new Error(`Duplicate Command Center item: ${normalizedId}`);
      }
      if ("action" in contribution) {
        if (ACTION_FORBIDDEN_FIELDS.some((field) => field in contribution)) {
          throw new Error(
            `Command Center item ${normalizedId} runs an action, so it takes its title, icon and context from the action and has no onSelect`,
          );
        }
        const resolvedAction = resolveRegisteredAction(contribution.action);
        if (!resolvedAction.ok) return safeNoop;
        return claimId(
          commandCenterItemIds,
          normalizedId,
          `Duplicate Command Center item: ${normalizedId}`,
        );
      }
      if (!normalizePluginText(contribution.title)) {
        throw new Error(`Command Center item ${normalizedId} has no title`);
      }
      validatePluginIcon(`Command Center item ${normalizedId}`, contribution.icon);
      if (!isSupportedContext(contribution.context, GLOBAL_WORKSPACE_AGENT_CONTEXTS)) {
        if (typeof contribution.context === "string") return safeNoop;
        throw new Error(`Command Center item ${normalizedId} has invalid context`);
      }
      if (typeof contribution.onSelect !== "function") {
        throw new Error(`Command Center item ${normalizedId} has no callback`);
      }
      return claimId(
        commandCenterItemIds,
        normalizedId,
        `Duplicate Command Center item: ${normalizedId}`,
      );
    },
    addSlashCommand(contribution: Record<string, unknown>) {
      const name = assertContributionId(contribution.name as string, "client slash command name");
      if (clientSlashCommandNames.has(name)) {
        throw new Error(`Duplicate client slash command: ${name}`);
      }
      if (!normalizePluginText(contribution.description)) {
        throw new Error(`Client slash command ${name} has no description`);
      }
      if (!isSupportedContext(contribution.context, WORKSPACE_AGENT_CONTEXTS)) {
        if (typeof contribution.context === "string") return safeNoop;
        throw new Error(`Client slash command ${name} has invalid context`);
      }
      if (typeof contribution.onSubmit !== "function") {
        throw new Error(`Client slash command ${name} has no callback`);
      }
      return claimId(clientSlashCommandNames, name, `Duplicate client slash command: ${name}`);
    },
    addAttachmentSource(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(contribution.id as string, "attachment source id");
      if (attachmentSourceIds.has(normalizedId)) {
        throw new Error(`Duplicate attachment source: ${normalizedId}`);
      }
      if (!normalizePluginText(contribution.title)) {
        throw new Error(`Attachment source ${normalizedId} has no title`);
      }
      validateSerializablePluginIcon(`Attachment source ${normalizedId}`, contribution.icon);
      if (!normalizePluginText(contribution.pickerTitle)) {
        throw new Error(`Attachment source ${normalizedId} has no picker title`);
      }
      if (!normalizePluginText(contribution.searchPlaceholder)) {
        throw new Error(`Attachment source ${normalizedId} has no search placeholder`);
      }
      const search = contribution.search;
      const method =
        isObjectRecord(search) && typeof search.name === "string" ? search.name.trim() : "";
      if (!method) throw new Error(`Attachment source ${normalizedId} has no search RPC`);
      return claimId(
        attachmentSourceIds,
        normalizedId,
        `Duplicate attachment source: ${normalizedId}`,
      );
    },
    addTheme(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(contribution.id as string, "theme id");
      return claimId(themeIds, normalizedId, `Duplicate theme: ${normalizedId}`);
    },
    addChatFooterItem(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(contribution.id as string, "chat footer item id");
      if (chatFooterItemIds.has(normalizedId)) {
        throw new Error(`Duplicate chat footer item: ${normalizedId}`);
      }
      if (!isComponentType(contribution.Component)) {
        throw new Error(`Chat footer item ${normalizedId} is not a component`);
      }
      return claimId(
        chatFooterItemIds,
        normalizedId,
        `Duplicate chat footer item: ${normalizedId}`,
      );
    },
    addTimelineTransformer(contribution: Record<string, unknown>) {
      const normalizedId = assertContributionId(
        contribution.id as string,
        "timeline transformer id",
      );
      if (timelineTransformerIds.has(normalizedId)) {
        throw new Error(`Duplicate timeline transformer: ${normalizedId}`);
      }
      const query = contribution.query;
      if (!isObjectRecord(query) || typeof query.itemType !== "string") {
        throw new Error(`Timeline transformer ${normalizedId} has no item type`);
      }
      if (!TIMELINE_ITEM_TYPES.has(query.itemType)) return safeNoop;
      if (typeof contribution.transform !== "function") {
        throw new Error(`Timeline transformer ${normalizedId} has no transform`);
      }
      if (contribution.id !== normalizedId) {
        throw new Error(`Invalid timeline transformer id: ${String(contribution.id)}`);
      }
      return claimId(
        timelineTransformerIds,
        normalizedId,
        `Duplicate timeline transformer: ${normalizedId}`,
      );
    },
    addTimelineRenderer(contribution: Record<string, unknown>) {
      const kind = assertContributionId(contribution.kind as string, "timeline renderer kind");
      if (!Number.isInteger(contribution.version) || Number(contribution.version) < 1) {
        throw new Error(`Timeline renderer ${kind} has invalid version`);
      }
      const rendererId = `${kind}/${String(contribution.version)}`;
      if (timelineRendererIds.has(rendererId)) {
        throw new Error(`Duplicate timeline renderer: ${rendererId}`);
      }
      if (
        !isObjectRecord(contribution.schema) ||
        typeof contribution.schema.safeParse !== "function"
      ) {
        throw new Error(`Timeline renderer ${rendererId} has no schema`);
      }
      if (typeof contribution.Component !== "function") {
        throw new Error(`Timeline renderer ${rendererId} is not a component`);
      }
      return claimId(timelineRendererIds, rendererId, `Duplicate timeline renderer: ${rendererId}`);
    },
    onNotificationOpen(handler: unknown) {
      if (typeof handler !== "function") {
        throw new Error("onNotificationOpen takes a callback function");
      }
      return safeNoop;
    },
    addComposerPill: registerButton,
    addHeaderButton: registerButton,
  };

  const context = new Proxy(contextTarget, {
    get(target, prop, receiver) {
      return Reflect.has(target, prop) ? Reflect.get(target, prop, receiver) : safeProxy;
    },
  });

  function verifyAfterSetup(): void {
    for (const item of legacySidebarItems) {
      if (!surfaceIds.has(item.surface)) {
        throw new Error(`Sidebar item ${item.id} references missing surface ${item.surface}`);
      }
    }
  }

  return { context, verifyAfterSetup };
}

function suppressRejection(value: unknown): void {
  if (
    value === safeProxy ||
    value === null ||
    (typeof value !== "object" && typeof value !== "function")
  ) {
    return;
  }
  const then = Reflect.get(value, "then");
  if (typeof then === "function") {
    void Promise.resolve(value).catch(() => undefined);
  }
}

export function validateClientBundle(bundle: string): void {
  const env = createInertGlobalEnvironment();
  const smokePluginMessages = new WeakSet<object>();
  const sourceUrl = `paseo-plugin-smoke://validation/${String(++smokeRunCounter)}.js`;
  trackSmokeSource(sourceUrl);
  try {
    const scope = NativeFunction(
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "setImmediate",
      "clearImmediate",
      "queueMicrotask",
      "Promise",
      "fetch",
      "process",
      "__DEV__",
      "globalThis",
      `return (\n${bundle}\n);\n//# sourceURL=${sourceUrl}`,
    ) as (...args: unknown[]) => unknown;
    const factory = scope(
      env.setTimeout,
      env.clearTimeout,
      env.setInterval,
      env.clearInterval,
      env.setImmediate,
      env.clearImmediate,
      env.queueMicrotask,
      env.Promise,
      env.fetch,
      env.process,
      env.devFlag,
      env.proxy,
    );
    if (typeof factory !== "function") return;
    const exports = factory(createRuntimeRequire(smokePluginMessages));
    const setup =
      exports !== null && typeof exports === "object" ? Reflect.get(exports, "default") : undefined;
    if (typeof setup !== "function") return;

    const { context, verifyAfterSetup } = createSmokeClientContext(smokePluginMessages);
    let entryCleanup: unknown;
    try {
      entryCleanup = setup(context);
      verifyAfterSetup();
    } finally {
      if (typeof entryCleanup === "function" && entryCleanup !== safeProxy) {
        try {
          suppressRejection(entryCleanup());
        } catch {
          // Ignore cleanup failures during smoke validation so valid bundles are not rejected.
        }
      } else {
        suppressRejection(entryCleanup);
      }
    }
  } finally {
    releaseSmokeSource(sourceUrl);
  }
}
