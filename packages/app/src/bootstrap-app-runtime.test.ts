import { readFileSync } from "node:fs";
import { createContext, runInContext } from "node:vm";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAppRuntime } from "./bootstrap-app-runtime";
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
    expectedModules: Record<string, (events: string[]) => unknown>;
    bootstrapModule: string;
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
  const modules: Record<string, unknown> = {
    [options.bootstrapModule]: {
      startAppRuntime: () => {
        events.push("startAppRuntime");
        return options.startAppRuntimeImpl();
      },
    },
  };
  for (const [specifier, createModule] of Object.entries(options.expectedModules)) {
    modules[specifier] = createModule(events);
  }

  const context = createContext({
    module: { exports: {} },
    exports: {},
    require: (specifier: string) => {
      if (!(specifier in modules)) {
        throw new Error(`Unexpected import "${specifier}" in ${relativePath}`);
      }
      return modules[specifier];
    },
  });
  runInContext(transpiled, context);
  return events;
}

const ENTRY_CASES = [
  {
    label: "Expo entry",
    path: "../index.ts",
    bootstrapModule: "./src/bootstrap-app-runtime",
    expectedMountEvent: "mount:RootApp",
    expectedModules: {
      "./src/polyfills/install-early": () => ({}),
      "./src/native-splash": () => ({ keepNativeSplash: () => {} }),
      "./src/styles/unistyles": () => ({}),
      "@expo/metro-runtime": () => ({}),
      "expo-router/build/fast-refresh": () => ({}),
      "expo-router/build/renderRootComponent": (events: string[]) => ({
        renderRootComponent: () => {
          events.push("mount:RootApp");
        },
      }),
      "./src/watchdog": () => ({ startWatchdog: () => {} }),
      "./src/root-app": () => ({ RootApp: () => null }),
    },
  },
  {
    label: "GPUI entry",
    path: "../gpui/index.js",
    bootstrapModule: "../src/bootstrap-app-runtime",
    expectedMountEvent: "mount:Paseo",
    expectedModules: {
      "./bootstrap": () => ({}),
      "../src/styles/unistyles": () => ({}),
      react: () => ({ createElement: () => null }),
      "react-native": (events: string[]) => ({
        AppRegistry: {
          registerComponent: (name: string) => {
            events.push(`mount:${name}`);
          },
        },
      }),
      "./adapters/unistyles": () => ({ UnistylesProvider: () => null }),
      "../src/root-app": () => ({ RootApp: () => null }),
    },
  },
] as const;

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

it.each(ENTRY_CASES)(
  "$label runs startAppRuntime before mounting and aborts mount when startup throws",
  ({ path, bootstrapModule, expectedModules, expectedMountEvent }) => {
    const events = executeEntry(path, {
      bootstrapModule,
      expectedModules,
      startAppRuntimeImpl: () => () => {},
    });
    expect(events).toEqual(["startAppRuntime", expectedMountEvent]);

    expect(() =>
      executeEntry(path, {
        bootstrapModule,
        expectedModules,
        startAppRuntimeImpl: () => {
          throw new Error("boom");
        },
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

  let catalogStarts = 0;
  let catalogStops = 0;
  let hydrateCalls = 0;
  const runtime = createAppRuntime({
    startPluginCatalogSync: () => {
      catalogStarts += 1;
      let stopped = false;
      return () => {
        if (stopped) {
          return;
        }
        stopped = true;
        catalogStops += 1;
      };
    },
    sweepOrphanedWorkspaceDrafts,
    hydrateLastWorkspaceSelection: async () => {
      hydrateCalls += 1;
    },
  });

  const stop = runtime.start();
  try {
    expect(runtime.start()).toBe(stop);
    expect(catalogStarts).toBe(1);
    expect(catalogStops).toBe(0);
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
    stop();
    expect(catalogStops).toBe(1);

    const restartedStop = runtime.start();
    try {
      expect(restartedStop).not.toBe(stop);
      expect(catalogStarts).toBe(2);
      expect(hydrateCalls).toBe(2);
    } finally {
      restartedStop();
    }
    expect(catalogStops).toBe(2);
  } finally {
    stop();
  }
});
