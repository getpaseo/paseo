import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAppRuntime } from "./bootstrap-app-runtime";
import { createPluginAudioOutput } from "./plugins/audio-output";
import type { PluginCatalogSyncDeps } from "./plugins/catalog-sync";
import { createPluginClientRuntime } from "./plugins/client-runtime";
import { PluginRegistry } from "./plugins/registry";
import { buildDraftStoreKey } from "./stores/draft-keys";
import { useDraftStore } from "./stores/draft-store";
import { useWorkspaceLayoutStore } from "./stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "./workspace-tabs/model";
import { sweepOrphanedWorkspaceDrafts } from "./workspace-tabs/sweep-orphaned-drafts";
import { clearAsyncStorageStub } from "../test-stubs/async-storage";

const SERVER_ID = "srv-bootstrap-test";
const WORKSPACE_ID = "ws-bootstrap-test";

function executeEntry(
  relativePath: string,
  options: {
    startAppRuntimeImpl: () => void;
    mountModule: string;
  },
): string[] {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const transpiled = ts.transpileModule(source, {
    fileName: relativePath,
    compilerOptions: {
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
      esModuleInterop: true,
    },
  }).outputText;

  const events: string[] = [];
  const stubs: Record<string, unknown> = {
    react: { createElement: () => null },
    "react-native": {
      AppRegistry: {
        registerComponent: (name: string) => {
          events.push(`mount:${name}`);
        },
      },
    },
    "expo-router/build/renderRootComponent": {
      renderRootComponent: () => {
        events.push("mount:RootApp");
      },
    },
    "./src/native-splash": { keepNativeSplash: () => {} },
    "./src/watchdog": { startWatchdog: () => {} },
    "./src/root-app": { RootApp: () => null },
    "../src/root-app": { RootApp: () => null },
    "./adapters/unistyles": { UnistylesProvider: () => null },
    "./src/bootstrap-app-runtime": {
      startAppRuntime: () => {
        events.push("startAppRuntime");
        return options.startAppRuntimeImpl();
      },
    },
    "../src/bootstrap-app-runtime": {
      startAppRuntime: () => {
        events.push("startAppRuntime");
        return options.startAppRuntimeImpl();
      },
    },
  };

  if (!(options.mountModule in stubs)) {
    throw new Error(`Missing stub for ${options.mountModule}`);
  }

  const context = createContext({
    module: { exports: {} },
    exports: {},
    require: (specifier: string) => stubs[specifier] ?? {},
  });
  runInContext(transpiled, context);
  return events;
}

function createTrackingCatalogDeps(): {
  deps: PluginCatalogSyncDeps;
  getActiveSubscriptions: () => number;
} {
  let activeSubscriptions = 0;
  const trackSubscription = () => {
    activeSubscriptions += 1;
    let unsubscribed = false;
    return () => {
      if (unsubscribed) {
        return;
      }
      unsubscribed = true;
      activeSubscriptions -= 1;
    };
  };

  const registry = new PluginRegistry({
    localeSource: {
      getLocale: () => "en",
      subscribe: () => () => {},
    },
    version: "1.0.0",
    createRuntime: createPluginClientRuntime,
    isExecutionApproved: () => true,
  });

  return {
    getActiveSubscriptions: () => activeSubscriptions,
    deps: {
      hosts: {
        getHosts: () => [],
        subscribeHostList: trackSubscription,
        subscribeAll: trackSubscription,
        getClient: () => null,
        getSnapshot: () => null,
      },
      features: {
        get: () => null,
        subscribe: trackSubscription,
      },
      audio: createPluginAudioOutput(),
      registry,
      onCatalogChanged: () => {},
    },
  };
}

beforeEach(() => {
  clearAsyncStorageStub();
  useDraftStore.setState({ drafts: {} });
  useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
});

afterEach(() => {
  clearAsyncStorageStub();
  useDraftStore.setState({ drafts: {} });
  useWorkspaceLayoutStore.setState({ layoutByWorkspace: {} });
});

it.each([
  {
    label: "Expo entry",
    path: "../index.ts",
    mountModule: "expo-router/build/renderRootComponent",
    expectedMountEvent: "mount:RootApp",
  },
  {
    label: "GPUI entry",
    path: "../gpui/index.js",
    mountModule: "react-native",
    expectedMountEvent: "mount:Paseo",
  },
])(
  "$label runs startAppRuntime before mounting and aborts mount when startup throws",
  ({ path, mountModule, expectedMountEvent }) => {
    const events = executeEntry(path, {
      startAppRuntimeImpl: () => () => {},
      mountModule,
    });
    expect(events).toEqual(["startAppRuntime", expectedMountEvent]);

    expect(() =>
      executeEntry(path, {
        startAppRuntimeImpl: () => {
          throw new Error("boom");
        },
        mountModule,
      }),
    ).toThrow("boom");
  },
);

it("starts catalog sync, discards only orphaned drafts, and hydrates workspace selection idempotently", async () => {
  const workspaceKey = buildWorkspaceTabPersistenceKey({
    serverId: SERVER_ID,
    workspaceId: WORKSPACE_ID,
  });
  if (!workspaceKey) {
    throw new Error("Expected workspace persistence key");
  }
  useWorkspaceLayoutStore.getState().openTab({
    workspaceKey,
    target: { kind: "draft", draftId: "open-1" },
    intent: "new",
    asTab: true,
  });

  const openDraftKey = buildDraftStoreKey({
    serverId: SERVER_ID,
    agentId: "",
    draftId: "open-1",
  });
  const orphanDraftKey = buildDraftStoreKey({
    serverId: SERVER_ID,
    agentId: "",
    draftId: "orphan-1",
  });
  useDraftStore.setState({
    drafts: {
      [openDraftKey]: {
        input: { text: "keep me", attachments: [] },
        lifecycle: "active",
        updatedAt: 100,
        version: 1,
      },
      [orphanDraftKey]: {
        input: { text: "drop me", attachments: [] },
        lifecycle: "active",
        updatedAt: 100,
        version: 1,
      },
    },
  });

  const { deps, getActiveSubscriptions } = createTrackingCatalogDeps();
  let hydrateCalls = 0;
  const runtime = createAppRuntime({
    pluginCatalog: deps,
    sweepOrphanedWorkspaceDrafts,
    hydrateLastWorkspaceSelection: async () => {
      hydrateCalls += 1;
    },
  });

  const stop = runtime.start();
  try {
    expect(runtime.start()).toBe(stop);
    expect(getActiveSubscriptions()).toBe(3);
    expect(hydrateCalls).toBe(1);

    await vi.waitFor(() => {
      expect(useDraftStore.getState().drafts[orphanDraftKey]).toMatchObject({
        lifecycle: "abandoned",
        input: { text: "", attachments: [] },
      });
    });
    expect(useDraftStore.getState().drafts[openDraftKey]).toMatchObject({
      lifecycle: "active",
      input: { text: "keep me", attachments: [] },
    });

    stop();
    expect(getActiveSubscriptions()).toBe(0);

    const restartedStop = runtime.start();
    try {
      expect(restartedStop).not.toBe(stop);
      expect(getActiveSubscriptions()).toBe(3);
      expect(hydrateCalls).toBe(2);
    } finally {
      restartedStop();
    }
    expect(getActiveSubscriptions()).toBe(0);
  } finally {
    stop();
  }
});
