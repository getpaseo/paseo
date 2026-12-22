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
    bootstrapModule: string;
  },
): { events: string[]; error: unknown } {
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
    [options.bootstrapModule]: {
      startAppRuntime: () => {
        events.push("startAppRuntime");
        return options.startAppRuntimeImpl();
      },
    },
  };

  const context = createContext({
    module: { exports: {} },
    exports: {},
    // Benign side-effect imports (polyfills, styles, diagnostics) evaluate as empty modules;
    // moving startAppRuntime behind one still fails because "startAppRuntime" is missing from events.
    require: (specifier: string) => modules[specifier] ?? {},
  });

  let error: unknown;
  try {
    runInContext(transpiled, context);
  } catch (caught) {
    error = caught;
  }
  return { events, error };
}

const ENTRY_CASES = [
  {
    label: "Expo entry",
    path: "../index.ts",
    bootstrapModule: "./src/bootstrap-app-runtime",
    expectedMountEvent: "mount:RootApp",
  },
  {
    label: "GPUI entry",
    path: "../gpui/index.js",
    bootstrapModule: "../src/bootstrap-app-runtime",
    expectedMountEvent: "mount:Paseo",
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
  ({ path, bootstrapModule, expectedMountEvent }) => {
    const ok = executeEntry(path, {
      bootstrapModule,
      startAppRuntimeImpl: () => () => {},
    });
    expect(ok.error).toBeUndefined();
    expect(ok.events).toEqual(["startAppRuntime", expectedMountEvent]);

    const boom = new Error("boom");
    const failed = executeEntry(path, {
      bootstrapModule,
      startAppRuntimeImpl: () => {
        throw boom;
      },
    });
    expect(failed.error).toBe(boom);
    expect(failed.events).toEqual(["startAppRuntime"]);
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
      return () => {
        catalogStops += 1;
      };
    },
    sweepOrphanedWorkspaceDrafts,
    hydrateLastWorkspaceSelection: async () => {
      hydrateCalls += 1;
    },
  });

  const stop = runtime.start();
  let restartedStop: (() => void) | null = null;
  try {
    // Repeat start while active must not re-run startup services.
    runtime.start();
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

    // Stopping twice invokes the underlying disposer exactly once.
    stop();
    stop();
    expect(catalogStops).toBe(1);

    restartedStop = runtime.start();
    expect(catalogStarts).toBe(2);
    expect(catalogStops).toBe(1);
    expect(hydrateCalls).toBe(2);

    // Calling the stale handle while the restarted runtime is active must not tear it down.
    stop();
    expect(catalogStops).toBe(1);
    runtime.start();
    expect(catalogStarts).toBe(2);
    expect(hydrateCalls).toBe(2);

    restartedStop();
    restartedStop();
    expect(catalogStops).toBe(2);
  } finally {
    stop();
    restartedStop?.();
  }
});
