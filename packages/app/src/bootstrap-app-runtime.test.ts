import { readFileSync } from "node:fs";
import ts from "typescript";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import AsyncStorage from "@react-native-async-storage/async-storage";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { pluginRegistry } from "@/plugins/registry";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { getIsLastWorkspaceSelectionHydrated } from "@/stores/navigation-active-workspace-store";
import { useSessionStore } from "@/stores/session-store";
import { clearAsyncStorageStub } from "../test-stubs/async-storage";

const SERVER_ID = "srv-bootstrap-test";

type Catalog = Awaited<ReturnType<DaemonClient["getPluginCatalog"]>>;
type Observation = ReturnType<DaemonClient["observeEvents"]>;
type Observer = Parameters<Observation["subscribe"]>[0];

function parseSource(relativePath: string) {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  return ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true);
}

function findNamedImportIndex(
  sourceFile: ts.SourceFile,
  expectedSpecifier: string,
  expectedName: string,
): number {
  return sourceFile.statements.findIndex((statement) => {
    if (!ts.isImportDeclaration(statement)) {
      return false;
    }
    if (
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== expectedSpecifier
    ) {
      return false;
    }
    const namedBindings = statement.importClause?.namedBindings;
    if (!namedBindings || !ts.isNamedImports(namedBindings)) {
      return false;
    }
    return namedBindings.elements.some((element) => element.name.text === expectedName);
  });
}

function findTopLevelCallIndex(
  sourceFile: ts.SourceFile,
  predicate: (call: ts.CallExpression) => boolean,
): number {
  return sourceFile.statements.findIndex(
    (statement) =>
      ts.isExpressionStatement(statement) &&
      ts.isCallExpression(statement.expression) &&
      predicate(statement.expression),
  );
}

function expectEntryCallsStartAppRuntime(
  relativePath: string,
  expectedSpecifier: string,
  expectedMountCallee: string,
) {
  const sourceFile = parseSource(relativePath);
  const importIndex = findNamedImportIndex(sourceFile, expectedSpecifier, "startAppRuntime");
  expect(
    importIndex,
    `${relativePath} must import startAppRuntime from ${expectedSpecifier}`,
  ).toBeGreaterThanOrEqual(0);

  const startIndex = findTopLevelCallIndex(
    sourceFile,
    (call) =>
      ts.isIdentifier(call.expression) &&
      call.expression.text === "startAppRuntime" &&
      call.arguments.length === 0,
  );
  expect(startIndex, `${relativePath} must call startAppRuntime() at top level`).toBeGreaterThan(
    importIndex,
  );

  const mountIndex = findTopLevelCallIndex(
    sourceFile,
    (call) => call.expression.getText(sourceFile) === expectedMountCallee,
  );
  expect(mountIndex, `${relativePath} must mount via ${expectedMountCallee}`).toBeGreaterThan(
    startIndex,
  );
}

class FakeCatalogDaemonClient extends DaemonClient {
  catalogFetches = 0;

  constructor() {
    super({ url: "ws://unused.test", clientId: "bootstrap-app-runtime-test" });
  }

  override async getPluginCatalog(): Promise<Catalog> {
    this.catalogFetches += 1;
    return [];
  }

  override async getDaemonConfig(): ReturnType<DaemonClient["getDaemonConfig"]> {
    return {
      requestId: "cfg-bootstrap-test",
      config: { pluginsEnabled: true } as Awaited<
        ReturnType<DaemonClient["getDaemonConfig"]>
      >["config"],
    };
  }

  override observeEvents(): Observation {
    const snapshot = {
      requestId: "req-bootstrap-test",
      subscriptionId: "sub-bootstrap-test",
    };
    const subscribers = new Set<Observer>();
    return {
      subscriptionId: snapshot.subscriptionId,
      ready: Promise.resolve(snapshot),
      subscribe: (observer) => {
        subscribers.add(observer);
        observer.snapshot(snapshot);
        return () => {
          subscribers.delete(observer);
        };
      },
      release: async () => {
        subscribers.clear();
      },
    };
  }
}

beforeEach(() => {
  clearAsyncStorageStub();
  pluginRegistry.removeHost(SERVER_ID);
  useSessionStore.setState((state) => {
    const nextSessions = { ...state.sessions };
    delete nextSessions[SERVER_ID];
    return { sessions: nextSessions };
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  pluginRegistry.removeHost(SERVER_ID);
  const runtime = getHostRuntimeStore() as unknown as {
    hosts: Array<{ serverId: string }>;
    controllers: Map<string, HostRuntimeController>;
  };
  runtime.hosts = runtime.hosts.filter((host) => host.serverId !== SERVER_ID);
  runtime.controllers.delete(SERVER_ID);
  useSessionStore.setState((state) => {
    const nextSessions = { ...state.sessions };
    delete nextSessions[SERVER_ID];
    return { sessions: nextSessions };
  });
});

it("wires both the Expo entry and the GPUI entry through startAppRuntime before mounting", () => {
  expectEntryCallsStartAppRuntime(
    "../index.ts",
    "./src/bootstrap-app-runtime",
    "renderRootComponent",
  );
  expectEntryCallsStartAppRuntime(
    "../gpui/index.js",
    "../src/bootstrap-app-runtime",
    "AppRegistry.registerComponent",
  );
});

it("starts plugin catalog sync, orphaned draft sweep, and workspace selection hydration idempotently", async () => {
  const { startAppRuntime } = await import("./bootstrap-app-runtime");
  const getItemSpy = vi.spyOn(AsyncStorage, "getItem");

  const fakeClient = new FakeCatalogDaemonClient();
  const runtime = getHostRuntimeStore() as unknown as {
    hosts: Array<{ serverId: string; label: string }>;
    controllers: Map<string, HostRuntimeController>;
  };
  const fakeController = {
    getClient: () => fakeClient,
    getSnapshot: () => ({
      connectionStatus: "online",
      connectionEpoch: 1,
      client: fakeClient,
      serverId: SERVER_ID,
    }),
    subscribe: () => () => {},
  } as unknown as HostRuntimeController;
  runtime.hosts = [...runtime.hosts, { serverId: SERVER_ID, label: "Test Host" }];
  runtime.controllers.set(SERVER_ID, fakeController);

  useSessionStore.setState((state) => ({
    sessions: {
      ...state.sessions,
      [SERVER_ID]: {
        serverInfo: {
          serverId: SERVER_ID,
          hostname: "test-host",
          version: "1.0.0",
          features: { plugins: true },
        },
      } as never,
    },
  }));

  const stop = startAppRuntime();
  try {
    expect(startAppRuntime()).toBe(stop);

    await vi.waitFor(() => {
      expect(getIsLastWorkspaceSelectionHydrated()).toBe(true);
    });
    expect(getItemSpy).toHaveBeenCalledWith("paseo:orphaned-workspace-drafts-swept");
    expect(
      getItemSpy.mock.calls.filter(([key]) => key === "paseo:orphaned-workspace-drafts-swept"),
    ).toHaveLength(1);

    await vi.waitFor(() => {
      expect(fakeClient.catalogFetches).toBe(1);
    });

    stop();
    const restartedStop = startAppRuntime();
    try {
      expect(restartedStop).not.toBe(stop);
      await vi.waitFor(() => {
        expect(fakeClient.catalogFetches).toBe(2);
      });
    } finally {
      restartedStop();
    }
  } finally {
    stop();
  }
});
