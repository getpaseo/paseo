import React, { useCallback, useMemo, type ReactElement, type ReactNode } from "react";
import { createInstalledPlugin, disposeInstalledPlugin } from "@/test/installed-plugin";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import {
  AssistantFileLinkResolverProvider,
  useAssistantFileLinkEnvironmentBridge,
  type InlinePathTarget,
} from "@/assistant-file-links";
import { useMarkdownOccurrenceBridge } from "@/components/markdown/occurrence-context";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentStore } from "@/attachments/types";
import * as adaptiveModalSheet from "@/components/adaptive-modal-sheet";
import { PENDING_MARKDOWN_IMAGE } from "@/components/markdown/source";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import { i18n } from "@/i18n/i18next";
import { saveAppSettings } from "@/hooks/use-settings";
import { DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES } from "@/hooks/use-settings/storage";
import { TestNavigationRouter } from "@/navigation/route-location/testing";
import {
  useWorkspaceMarkdownPathOpener,
  WorkspaceMarkdownLinks,
} from "@/screens/workspace/markdown-links";
import { WorkspaceProvider, WorkspaceScreenModelProvider } from "@/workspace/context";
import { createTestWorkspaceScreenModel } from "@/workspace/screen-model/testing";
import {
  getHostRuntimeStore,
  type HostRuntimeController,
  type HostRuntimeSnapshot,
} from "@/runtime/host-runtime";
import type { ActiveWorkspaceSelection } from "@/stores/last-workspace-selection";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import {
  collectAllTabs,
  DEFAULT_PANE_ID,
  findPaneContainingTab,
  useWorkspaceLayoutStore,
} from "@/stores/workspace-layout-store";
import { seedSessionHosts, seedSessionWorkspaces } from "@/test/seed-session";
import { workspaceRef } from "@/workspace/ref";
import {
  PluginInstallationProvider,
  usePluginInstallationServerIdBridge,
} from "../installation-provider";
import type { InstalledPlugin } from "../types";
import { Markdown } from "./markdown";
import { Modal } from "./modal";

// Valid 1x1 PNG so Chromium's Image decoder reports naturalWidth = 1, naturalHeight = 1.
const TINY_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const TINY_PNG_DATA_URI = `data:image/png;base64,${TINY_PNG_BASE64}`;
const TINY_PNG_BYTES = Uint8Array.from(atob(TINY_PNG_BASE64), (character) =>
  character.charCodeAt(0),
);

function createMemoryAttachmentStore(): AttachmentStore {
  const bytesById = new Map<string, { bytes: Uint8Array<ArrayBuffer>; mimeType: string }>();
  const objectUrls = new Set<string>();
  return {
    storageType: "web-indexeddb",
    async save(input) {
      const id = input.id ?? `att_${bytesById.size + 1}`;
      const rawBytes =
        input.source.kind === "bytes" ? new Uint8Array(input.source.bytes) : new Uint8Array();
      bytesById.set(id, {
        bytes: rawBytes,
        mimeType: input.mimeType ?? "image/png",
      });
      return {
        id,
        mimeType: input.mimeType ?? "image/png",
        storageType: "web-indexeddb",
        storageKey: id,
        fileName: input.fileName,
        byteSize: rawBytes.byteLength,
        createdAt: 1,
      };
    },
    async find(input) {
      const entry = bytesById.get(input.storageKey ?? input.id);
      if (!entry) return null;
      return {
        id: input.id,
        mimeType: entry.mimeType,
        storageType: "web-indexeddb",
        storageKey: input.id,
        fileName: input.fileName,
        byteSize: entry.bytes.byteLength,
        createdAt: 1,
      };
    },
    async encodeBase64() {
      return TINY_PNG_BASE64;
    },
    async readBytes({ attachment }) {
      return bytesById.get(attachment.id)?.bytes ?? TINY_PNG_BYTES;
    },
    async resolvePreviewUrl({ attachment }) {
      const stored = bytesById.get(attachment.id);
      const blob = new Blob([stored?.bytes ?? TINY_PNG_BYTES], {
        type: stored?.mimeType ?? "image/png",
      });
      const url = URL.createObjectURL(blob);
      objectUrls.add(url);
      return url;
    },
    async releasePreviewUrl({ url }) {
      if (objectUrls.has(url)) {
        URL.revokeObjectURL(url);
        objectUrls.delete(url);
      }
    },
    async delete({ attachment }) {
      bytesById.delete(attachment.id);
    },
    async garbageCollect() {},
  };
}

const createdClients: DaemonClient[] = [];

function createFakeHostClient() {
  const reads: { cwd: string; path: string; ifRevision?: string }[] = [];
  const fullTransfers: { cwd: string; path: string; revision: string }[] = [];
  const directories = new Set<string>();
  let currentRevision = "rev-plugin-1";
  const client = new DaemonClient({
    url: "ws://127.0.0.1:1",
    clientId: `plugin-markdown-host-${createdClients.length + 1}`,
    reconnect: { enabled: false },
  });
  client.readFileConditional = async (
    cwd: string,
    path: string,
    options?: { ifRevision?: string },
  ) => {
    reads.push({
      cwd,
      path,
      ...(options?.ifRevision !== undefined ? { ifRevision: options.ifRevision } : {}),
    });
    if (options?.ifRevision && options.ifRevision === currentRevision) {
      return {
        status: "not_modified",
        kind: "image",
        path,
        mime: "image/png",
        size: TINY_PNG_BYTES.byteLength,
        modifiedAt: "2026-11-28T00:00:00.000Z",
        revision: currentRevision,
      };
    }
    fullTransfers.push({ cwd, path, revision: currentRevision });
    return {
      status: "modified",
      kind: "image",
      path,
      mime: "image/png",
      size: TINY_PNG_BYTES.byteLength,
      modifiedAt: "2026-11-28T00:00:00.000Z",
      revision: currentRevision,
      bytes: TINY_PNG_BYTES,
    };
  };
  client.listDirectory = async (cwd: string, path = ".") => {
    if (!directories.has(path)) throw new Error("Not a directory");
    return { cwd, path, entries: [], error: null, requestId: "list" };
  };
  createdClients.push(client);
  return {
    reads,
    fullTransfers,
    directories,
    setRevision(revision: string) {
      currentRevision = revision;
    },
    client,
  };
}

function setHostRuntimeClient(serverId: string, client: DaemonClient | null) {
  const controllers = (
    getHostRuntimeStore() as unknown as {
      controllers: Map<string, HostRuntimeController>;
    }
  ).controllers;
  const controller = controllers.get(serverId);
  if (!controller) throw new Error(`Host runtime controller for ${serverId} was not initialized`);
  (
    controller as unknown as {
      updateSnapshot: (
        patch: Partial<Omit<HostRuntimeSnapshot, "serverId" | "clientGeneration">>,
      ) => void;
    }
  ).updateSnapshot({ client });
}

const createdPlugins: InstalledPlugin[] = [];

function makePlugin(serverId: string): InstalledPlugin {
  const plugin = createInstalledPlugin(serverId);
  createdPlugins.push(plugin);
  return plugin;
}

async function expectLoadedImage(
  root: ParentNode,
  alt: string,
  expectedSrcPrefix: string,
): Promise<HTMLImageElement> {
  let matched: HTMLImageElement | null = null;
  await waitFor(() => {
    const img = root.querySelector<HTMLImageElement>(`img[alt="${alt}"]`);
    expect(img).not.toBeNull();
    expect(img?.getAttribute("src")).not.toBe(PENDING_MARKDOWN_IMAGE);
    expect(img?.getAttribute("src")?.startsWith(expectedSrcPrefix)).toBe(true);
    expect(img?.complete).toBe(true);
    expect(img?.naturalWidth).toBeGreaterThan(0);
    matched = img;
  });
  return matched!;
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  __setAttachmentStoreForTests(createMemoryAttachmentStore());
});

afterEach(async () => {
  cleanup();
  getHostRuntimeStore().syncHosts([]);
  for (const client of createdClients.splice(0)) {
    await client.close().catch(() => undefined);
  }
  for (const plugin of createdPlugins.splice(0)) {
    await disposeInstalledPlugin(plugin);
  }
  __setAttachmentStoreForTests(null);
});

describe("plugin Markdown local images", () => {
  it("loads local absolute and file:// PNG paths through the plugin host client", async () => {
    const serverId = "srv_plugin_markdown_abs";
    seedSessionHosts([serverId]);
    const host = createFakeHostClient();
    setHostRuntimeClient(serverId, host.client);
    const plugin = makePlugin(serverId);

    const { container } = render(
      <PluginInstallationProvider plugin={plugin}>
        <Markdown>
          {"![Before](/tmp/screenshots/before.png)\n\n![After](file:///tmp/screenshots/after.png)"}
        </Markdown>
      </PluginInstallationProvider>,
    );

    await expectLoadedImage(container, "Before", "blob:");
    await expectLoadedImage(container, "After", "blob:");
    expect(host.reads).toEqual([
      { cwd: "/", path: "/tmp/screenshots/before.png" },
      { cwd: "/", path: "/tmp/screenshots/after.png" },
    ]);
  });

  it("renders data: URLs directly without calling host readFile", async () => {
    const serverId = "srv_plugin_markdown_direct";
    seedSessionHosts([serverId]);
    const host = createFakeHostClient();
    setHostRuntimeClient(serverId, host.client);
    const plugin = makePlugin(serverId);

    const { container } = render(
      <PluginInstallationProvider plugin={plugin}>
        <Markdown>{`![Inline](${TINY_PNG_DATA_URI})`}</Markdown>
      </PluginInstallationProvider>,
    );

    await expectLoadedImage(container, "Inline", "data:image/png;base64,");
    expect(host.reads).toEqual([]);
  });

  it("keeps local images pending while the plugin host is disconnected and resolves once connected", async () => {
    const serverId = "srv_plugin_markdown_reconnect";
    seedSessionHosts([serverId]);
    setHostRuntimeClient(serverId, null);
    const plugin = makePlugin(serverId);

    const { container } = render(
      <PluginInstallationProvider plugin={plugin}>
        <Markdown>{"![Deferred](/tmp/screenshots/deferred.png)"}</Markdown>
      </PluginInstallationProvider>,
    );

    await waitFor(() => {
      const img = container.querySelector<HTMLImageElement>('img[alt="Deferred"]');
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe(PENDING_MARKDOWN_IMAGE);
    });

    const host = createFakeHostClient();
    setHostRuntimeClient(serverId, host.client);

    await expectLoadedImage(container, "Deferred", "blob:");
    expect(host.reads).toEqual([{ cwd: "/", path: "/tmp/screenshots/deferred.png" }]);
  });

  it("falls back cleanly to alt text when rendered outside any plugin host", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container } = render(
      <QueryClientProvider client={queryClient}>
        <Markdown>{"![Missing](/tmp/screenshots/missing.png)"}</Markdown>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(container.querySelector('img[alt="Missing"]')).toBeNull();
      expect(container.textContent).toContain("Missing");
    });
  });

  it("preserves the plugin host context across a separate portal tree via its bridge", async () => {
    const serverId = "srv_plugin_markdown_portal";
    seedSessionHosts([serverId]);
    const host = createFakeHostClient();
    setHostRuntimeClient(serverId, host.client);
    const plugin = makePlugin(serverId);

    let capturedBridge: ((children: ReactNode) => ReactNode) | null = null;
    function CaptureBridge() {
      const bridgeServerId = usePluginInstallationServerIdBridge();
      const bridgeFileLinks = useAssistantFileLinkEnvironmentBridge();
      capturedBridge = (children) => (
        <QueryClientProvider client={plugin.queryClient}>
          {bridgeFileLinks(bridgeServerId(children))}
        </QueryClientProvider>
      );
      return null;
    }

    render(
      <PluginInstallationProvider plugin={plugin}>
        <CaptureBridge />
      </PluginInstallationProvider>,
    );
    const bridge = capturedBridge as ((children: ReactNode) => ReactNode) | null;
    if (!bridge) throw new Error("Expected portal bridge to be captured");

    const portalHost = document.createElement("div");
    document.body.append(portalHost);
    const portal = render(
      <>{bridge(<Markdown>{"![ModalShot](/tmp/screenshots/modal.png)"}</Markdown>)}</>,
      { container: portalHost },
    );
    try {
      await expectLoadedImage(portalHost, "ModalShot", "blob:");
      expect(host.reads).toEqual([{ cwd: "/", path: "/tmp/screenshots/modal.png" }]);
    } finally {
      portal.unmount();
      portalHost.remove();
    }
  });

  it("resolves workspace-relative images on the same host and never borrows a different host's workspace client", async () => {
    const pluginHostId = "srv_plugin_ws_same";
    const otherHostId = "srv_plugin_ws_other";
    seedSessionHosts([pluginHostId, otherHostId]);
    const sameHost = createFakeHostClient();
    const otherHost = createFakeHostClient();
    setHostRuntimeClient(pluginHostId, sameHost.client);
    setHostRuntimeClient(otherHostId, null);

    const sameHostPlugin = makePlugin(pluginHostId);
    const { container, unmount } = render(
      <AssistantFileLinkResolverProvider
        serverId={pluginHostId}
        workspaceRoot="/repo"
        client={sameHost.client}
      >
        <PluginInstallationProvider plugin={sameHostPlugin}>
          <Markdown>{"![Chart](docs/chart.png)"}</Markdown>
        </PluginInstallationProvider>
      </AssistantFileLinkResolverProvider>,
    );

    await expectLoadedImage(container, "Chart", "blob:");
    expect(sameHost.reads).toEqual([{ cwd: "/repo", path: "docs/chart.png" }]);
    unmount();

    const otherHostPlugin = makePlugin(otherHostId);
    const crossHost = render(
      <AssistantFileLinkResolverProvider
        serverId={pluginHostId}
        workspaceRoot="/repo"
        client={otherHost.client}
      >
        <PluginInstallationProvider plugin={otherHostPlugin}>
          <Markdown>{"![Isolated](/tmp/screenshots/isolated.png)"}</Markdown>
        </PluginInstallationProvider>
      </AssistantFileLinkResolverProvider>,
    );

    await waitFor(() => {
      const img = crossHost.container.querySelector<HTMLImageElement>('img[alt="Isolated"]');
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe(PENDING_MARKDOWN_IMAGE);
    });
    expect(otherHost.reads).toEqual([]);
  });

  it("revalidates unchanged images with 0 binary transfers on plugin remount and reuses in-memory cache in portals", async () => {
    const serverId = "srv_plugin_markdown_remount";
    seedSessionHosts([serverId]);
    const host = createFakeHostClient();
    setHostRuntimeClient(serverId, host.client);
    const plugin = makePlugin(serverId);
    const md = "![DecisionBefore](/tmp/screenshots/decision-before.png)";

    const firstMount = render(
      <PluginInstallationProvider plugin={plugin}>
        <Markdown>{md}</Markdown>
      </PluginInstallationProvider>,
    );
    await expectLoadedImage(firstMount.container, "DecisionBefore", "blob:");
    expect(host.fullTransfers).toEqual([
      { cwd: "/", path: "/tmp/screenshots/decision-before.png", revision: "rev-plugin-1" },
    ]);
    firstMount.unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const secondMount = render(
      <PluginInstallationProvider plugin={plugin}>
        <Markdown>{md}</Markdown>
      </PluginInstallationProvider>,
    );
    await expectLoadedImage(secondMount.container, "DecisionBefore", "blob:");
    expect(host.fullTransfers).toHaveLength(1);
    expect(host.reads[1]?.ifRevision).toBe("rev-plugin-1");

    // Host updates the file -> next reopen detects revision change and downloads updated bytes.
    host.setRevision("rev-plugin-2");
    secondMount.unmount();
    await new Promise((resolve) => setTimeout(resolve, 20));

    const thirdMount = render(
      <PluginInstallationProvider plugin={plugin}>
        <Markdown>{md}</Markdown>
      </PluginInstallationProvider>,
    );
    await expectLoadedImage(thirdMount.container, "DecisionBefore", "blob:");
    expect(host.fullTransfers).toHaveLength(2);
    expect(host.reads[2]?.ifRevision).toBe("rev-plugin-1");

    // While mounted, a modal portal bridging occurrence context reuses the in-memory acquisition with zero RPCs.
    const readsBeforePortal = host.reads.length;
    let capturedBridge: ((children: ReactNode) => ReactNode) | null = null;
    function CaptureBridge() {
      const bridgeServerId = usePluginInstallationServerIdBridge();
      const bridgeFileLinks = useAssistantFileLinkEnvironmentBridge();
      const bridgeOccurrence = useMarkdownOccurrenceBridge();
      capturedBridge = (children) => (
        <QueryClientProvider client={plugin.queryClient}>
          {bridgeOccurrence(bridgeFileLinks(bridgeServerId(children)))}
        </QueryClientProvider>
      );
      return null;
    }

    const portalTrigger = render(
      <PluginInstallationProvider plugin={plugin}>
        <CaptureBridge />
      </PluginInstallationProvider>,
    );
    const bridge = capturedBridge as ((children: ReactNode) => ReactNode) | null;
    if (!bridge) throw new Error("Expected bridge");

    const portalHost = document.createElement("div");
    document.body.append(portalHost);
    const portal = render(<>{bridge(<Markdown>{md}</Markdown>)}</>, { container: portalHost });
    try {
      await expectLoadedImage(portalHost, "DecisionBefore", "blob:");
      expect(host.reads.length).toBe(readsBeforePortal);
    } finally {
      portal.unmount();
      portalHost.remove();
      portalTrigger.unmount();
      thirdMount.unmount();
    }
  });
});

const REPO_WEB_URL = "https://github.com/acme/repo";

function workspaceDescriptor(id: string): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id,
    projectId: `project-${id}`,
    projectDisplayName: id,
    projectRootPath: `/repo/${id}`,
    workspaceDirectory: `/repo/${id}`,
    projectKind: "git",
    workspaceKind: "local_checkout",
    name: id,
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: null,
    scripts: [],
    forge: "github",
    gitRuntime: { remoteUrl: `${REPO_WEB_URL}.git` },
  };
}

/** A connected host that knows `workspaceIds`, with a plugin client that serves its files. */
async function connectHost(serverId: string, workspaceIds: readonly string[]) {
  await vi.waitFor(() =>
    expect(useSessionStore.getState().sessions[serverId]?.hasRestoredCachedDirectory).toBe(true),
  );
  seedSessionWorkspaces(serverId, new Map(workspaceIds.map((id) => [id, workspaceDescriptor(id)])));
  const host = createFakeHostClient();
  setHostRuntimeClient(serverId, host.client);
  return host;
}

function openedTabs(serverId: string, workspaceId: string) {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[`${serverId}:${workspaceId}`];
  return layout ? collectAllTabs(layout.root).map((tab) => tab.target) : [];
}

/** The workspace a plugin surface happens to be in, as the workspace shell provides it. */
function AmbientWorkspace({
  serverId,
  workspaceId,
  client,
  opened,
  children,
}: {
  serverId: string;
  workspaceId: string;
  client: DaemonClient;
  opened: string[];
  children: ReactNode;
}) {
  const openFile = useCallback(
    (target: InlinePathTarget) => {
      opened.push(target.path);
    },
    [opened],
  );
  return (
    <AssistantFileLinkResolverProvider
      client={client}
      serverId={serverId}
      workspace={workspaceRef(serverId, workspaceId)}
      workspaceRoot={`/repo/${workspaceId}`}
      onOpenWorkspaceFile={openFile}
    >
      <ForgeShorthandProvider forge="github" remoteUrl={`${REPO_WEB_URL}.git`} forgeWeb={null}>
        {children}
      </ForgeShorthandProvider>
    </AssistantFileLinkResolverProvider>
  );
}

/** The workspace screen's own Markdown link wiring, on its real screen model. */
function WorkspaceOnScreen({
  serverId,
  workspaceId,
  children,
}: {
  serverId: string;
  workspaceId: string;
  children: ReactNode;
}) {
  const { workspace, model } = useMemo(() => {
    const ref = workspaceRef(serverId, workspaceId);
    const screenModel = createTestWorkspaceScreenModel(ref);
    screenModel.bindScreen({
      directory: `/repo/${workspaceId}`,
      branchName: null,
      providers: undefined,
      openInSidePane: DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES,
    });
    return { workspace: ref, model: screenModel };
  }, [serverId, workspaceId]);
  return (
    <WorkspaceProvider workspace={workspace}>
      <WorkspaceScreenModelProvider model={model}>
        <ScreenMarkdownLinks>{children}</ScreenMarkdownLinks>
      </WorkspaceScreenModelProvider>
    </WorkspaceProvider>
  );
}

function ScreenMarkdownLinks({ children }: { children: ReactNode }) {
  const paths = useWorkspaceMarkdownPathOpener({ isFocused: true, activeTabId: null });
  return (
    <WorkspaceMarkdownLinks onOpenWorkspaceFile={paths.openPath}>{children}</WorkspaceMarkdownLinks>
  );
}

const sourceLink = () => page.getByRole("link", { name: "source", exact: true });
const SOURCE_MARKDOWN = "[source](src/index.ts:42)";
const SOURCE_TAB = { kind: "file", path: "src/index.ts", lineStart: 42 };
/** Named outside a render, so links can offer a menu without a new object on each one. */
const SILENT_TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };
const actionScopes = createActionScopeStore();
const actions = createActionRegistry({ scopes: actionScopes });
const OTHER_HOST_WORKSPACE = {
  kind: "workspace",
  key: "srv_ws_ref_other:ws-a",
  hostId: "srv_ws_ref_other",
  id: "ws-a",
} as const;

/** The workspaces that reached the screen, in order. */
const shownWorkspaces: ActiveWorkspaceSelection[] = [];
let queryClient: QueryClient;

function recordShownWorkspace(selection: ActiveWorkspaceSelection) {
  shownWorkspaces.push(selection);
}

/** A running app that is not on any workspace, with the real navigation stack. */
function AppScreen({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <TestNavigationRouter onCommitActiveWorkspace={recordShownWorkspace}>
        {children}
      </TestNavigationRouter>
    </QueryClientProvider>
  );
}

function renderInApp(ui: ReactElement) {
  return render(ui, { wrapper: AppScreen });
}

/** The pane of `workspaceId` that holds the file tab a source link opens. */
function sourcePane(serverId: string, workspaceId: string): string | undefined {
  const layout = useWorkspaceLayoutStore.getState().layoutByWorkspace[`${serverId}:${workspaceId}`];
  const tab = layout && collectAllTabs(layout.root).find((entry) => entry.target.kind === "file");
  return tab ? findPaneContainingTab(layout.root, tab.tabId)?.id : undefined;
}

describe("plugin Markdown workspace", () => {
  beforeEach(async () => {
    queryClient = new QueryClient();
    shownWorkspaces.length = 0;
    useWorkspaceLayoutStore.getState().setLayoutMode("split-panes");
    await page.viewport(1280, 900);
    await vi.waitFor(() => expect(useWorkspaceLayoutStore.persist.hasHydrated()).toBe(true));
    useWorkspaceLayoutStore.setState({
      layoutByWorkspace: {},
      explorerSidebarPaneIdByWorkspace: {},
    });
  });

  afterEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useSessionStore.setState({ sessions: {} });
  });

  it("keeps the surrounding workspace when workspace is omitted", async () => {
    const serverId = "srv_ws_omitted";
    seedSessionHosts([serverId]);
    const host = await connectHost(serverId, ["ws-a"]);
    const opened: string[] = [];

    const { container } = renderInApp(
      <AmbientWorkspace serverId={serverId} workspaceId="ws-a" client={host.client} opened={opened}>
        <PluginInstallationProvider plugin={makePlugin(serverId)}>
          <Markdown>{`![Chart](docs/chart.png)\n\n${SOURCE_MARKDOWN}`}</Markdown>
        </PluginInstallationProvider>
      </AmbientWorkspace>,
    );

    await expectLoadedImage(container, "Chart", "blob:");
    await sourceLink().click();
    await vi.waitFor(() => expect(opened).toEqual(["/repo/ws-a/src/index.ts"]));
    expect(host.reads).toEqual([{ cwd: "/repo/ws-a", path: "docs/chart.png" }]);
    expect(openedTabs(serverId, "ws-a")).toEqual([]);
  });

  it("resolves images, forge references and file links of a named workspace outside any workspace", async () => {
    const serverId = "srv_ws_named";
    seedSessionHosts([serverId]);
    const host = await connectHost(serverId, ["ws-a"]);
    const openWindow = vi.spyOn(window, "open").mockImplementation(() => null);

    const { container } = renderInApp(
      <PluginInstallationProvider plugin={makePlugin(serverId)}>
        <Markdown workspace="ws-a">
          {`![Chart](docs/chart.png)\n\nFixed in #12\n\n${SOURCE_MARKDOWN}`}
        </Markdown>
      </PluginInstallationProvider>,
    );

    await expectLoadedImage(container, "Chart", "blob:");
    expect(host.reads).toEqual([{ cwd: "/repo/ws-a", path: "docs/chart.png" }]);

    await page.getByRole("link", { name: "#12", exact: true }).click();
    await vi.waitFor(() => expect(openWindow).toHaveBeenCalledTimes(1));
    expect(openWindow.mock.calls[0]?.[0]).toBe(`${REPO_WEB_URL}/issues/12`);

    await sourceLink().click();
    await vi.waitFor(() => expect(openedTabs(serverId, "ws-a")).toContainEqual(SOURCE_TAB));
    await vi.waitFor(() => expect(shownWorkspaces).toEqual([{ serverId, workspaceId: "ws-a" }]));
  });

  it("goes to the workspace to show one of its folders", async () => {
    const serverId = "srv_ws_folder";
    seedSessionHosts([serverId]);
    const host = await connectHost(serverId, ["ws-a"]);
    host.directories.add("src");

    renderInApp(
      <PluginInstallationProvider plugin={makePlugin(serverId)}>
        <Markdown workspace="ws-a">{"[folder](src/)"}</Markdown>
      </PluginInstallationProvider>,
    );

    await page.getByRole("link", { name: "folder", exact: true }).click();
    await vi.waitFor(() => expect(shownWorkspaces).toEqual([{ serverId, workspaceId: "ws-a" }]));
    expect(openedTabs(serverId, "ws-a")).toContainEqual({ kind: "files" });
  });

  it("uses the named workspace instead of the surrounding one", async () => {
    const serverId = "srv_ws_override";
    seedSessionHosts([serverId]);
    const host = await connectHost(serverId, ["ws-a", "ws-b"]);
    const openedInA: string[] = [];

    const { container } = renderInApp(
      <AmbientWorkspace
        serverId={serverId}
        workspaceId="ws-a"
        client={host.client}
        opened={openedInA}
      >
        <PluginInstallationProvider plugin={makePlugin(serverId)}>
          <Markdown workspace="ws-b">{`![Chart](docs/chart.png)\n\n${SOURCE_MARKDOWN}`}</Markdown>
        </PluginInstallationProvider>
      </AmbientWorkspace>,
    );

    await expectLoadedImage(container, "Chart", "blob:");
    expect(host.reads).toEqual([{ cwd: "/repo/ws-b", path: "docs/chart.png" }]);
    await sourceLink().click();
    await vi.waitFor(() => expect(openedTabs(serverId, "ws-b")).toContainEqual(SOURCE_TAB));
    await vi.waitFor(() => expect(shownWorkspaces).toEqual([{ serverId, workspaceId: "ws-b" }]));
    expect(openedInA).toEqual([]);
  });

  it("opens files the way the surrounding workspace does when it is the named one", async () => {
    const serverId = "srv_ws_same_named";
    seedSessionHosts([serverId]);
    const host = await connectHost(serverId, ["ws-a"]);
    const opened: string[] = [];

    renderInApp(
      <AmbientWorkspace serverId={serverId} workspaceId="ws-a" client={host.client} opened={opened}>
        <PluginInstallationProvider plugin={makePlugin(serverId)}>
          <Markdown workspace="ws-a">{SOURCE_MARKDOWN}</Markdown>
        </PluginInstallationProvider>
      </AmbientWorkspace>,
    );

    await sourceLink().click();
    await vi.waitFor(() => expect(opened).toEqual(["/repo/ws-a/src/index.ts"]));
    expect(shownWorkspaces).toEqual([]);
  });

  it("reads a workspace reference's files from that reference's host", async () => {
    const pluginHostId = "srv_ws_ref_plugin";
    const otherHostId = OTHER_HOST_WORKSPACE.hostId;
    seedSessionHosts([pluginHostId, otherHostId]);
    const pluginHost = await connectHost(pluginHostId, ["ws-a"]);
    const otherHost = await connectHost(otherHostId, ["ws-a"]);

    const { container } = renderInApp(
      <PluginInstallationProvider plugin={makePlugin(pluginHostId)}>
        <Markdown workspace={OTHER_HOST_WORKSPACE}>
          {`![Chart](docs/chart.png)\n\n${SOURCE_MARKDOWN}`}
        </Markdown>
      </PluginInstallationProvider>,
    );

    await expectLoadedImage(container, "Chart", "blob:");
    expect(otherHost.reads).toEqual([{ cwd: "/repo/ws-a", path: "docs/chart.png" }]);
    expect(pluginHost.reads).toEqual([]);
    await sourceLink().click();
    await vi.waitFor(() => expect(openedTabs(otherHostId, "ws-a")).toContainEqual(SOURCE_TAB));
    expect(openedTabs(pluginHostId, "ws-a")).toEqual([]);
    await vi.waitFor(() =>
      expect(shownWorkspaces).toEqual([{ serverId: otherHostId, workspaceId: "ws-a" }]),
    );
  });

  it("resolves nothing for a workspace the host does not have, not even the surrounding one", async () => {
    const serverId = "srv_ws_unknown";
    seedSessionHosts([serverId]);
    const host = await connectHost(serverId, ["ws-a"]);
    const opened: string[] = [];

    const { container } = renderInApp(
      <AmbientWorkspace serverId={serverId} workspaceId="ws-a" client={host.client} opened={opened}>
        <PluginInstallationProvider plugin={makePlugin(serverId)}>
          <Markdown workspace="gone">{`![Chart](docs/chart.png) then #12`}</Markdown>
        </PluginInstallationProvider>
      </AmbientWorkspace>,
    );

    await vi.waitFor(() => expect(container.textContent).toContain("Chart"));
    expect(container.querySelector('img[alt="Chart"]')).toBeNull();
    expect(page.getByRole("link", { name: "#12" }).query()).toBeNull();
    expect(host.reads).toEqual([]);
  });

  it("offers no action that only changes a workspace that is not on screen", async () => {
    const serverId = "srv_ws_menu";
    seedSessionHosts([serverId]);
    await connectHost(serverId, ["ws-a"]);

    renderInApp(
      <ToastApiProvider api={SILENT_TOAST}>
        <ActionRegistryProvider actions={actions} scopes={actionScopes}>
          <PluginInstallationProvider plugin={makePlugin(serverId)}>
            <Markdown workspace="ws-a">{SOURCE_MARKDOWN}</Markdown>
          </PluginInstallationProvider>
        </ActionRegistryProvider>
      </ToastApiProvider>,
    );

    await sourceLink().click({ button: "right" });
    await expect.element(page.getByTestId("markdown-link-menu-copy-path")).toBeVisible();
    await expect.element(page.getByTestId("markdown-link-menu-open")).toBeVisible();
    expect(page.getByTestId("markdown-link-menu-reveal-in-files").query()).toBeNull();
  });

  it("closes a plugin modal to show the file a link in it opens", async () => {
    const serverId = "srv_ws_modal";
    seedSessionHosts([serverId]);
    await connectHost(serverId, ["ws-a"]);
    const onOpenChange = vi.fn();
    // Modal.Content loads its sheet with a Metro `require`, which Vite does not provide.
    vi.stubGlobal("require", (request: string) => {
      if (request !== "../../components/adaptive-modal-sheet") {
        throw new Error(`Unexpected require: ${request}`);
      }
      return adaptiveModalSheet;
    });

    renderInApp(
      <ToastApiProvider api={SILENT_TOAST}>
        <ActionRegistryProvider actions={actions} scopes={actionScopes}>
          <PluginInstallationProvider plugin={makePlugin(serverId)}>
            <Modal title="Summary" open onOpenChange={onOpenChange}>
              <Modal.Content>
                <Markdown workspace="ws-a">{SOURCE_MARKDOWN}</Markdown>
              </Modal.Content>
            </Modal>
          </PluginInstallationProvider>
        </ActionRegistryProvider>
      </ToastApiProvider>,
    );

    await sourceLink().click();

    await vi.waitFor(() => expect(openedTabs(serverId, "ws-a")).toContainEqual(SOURCE_TAB));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("reads the new workspace's image when only the workspace changes", async () => {
    const serverId = "srv_ws_switch";
    seedSessionHosts([serverId]);
    const host = await connectHost(serverId, ["ws-a", "ws-b"]);
    const plugin = makePlugin(serverId);
    const chart = (workspaceId: string) => (
      <PluginInstallationProvider plugin={plugin}>
        <Markdown workspace={workspaceId}>{"![Chart](docs/chart.png)"}</Markdown>
      </PluginInstallationProvider>
    );

    const { container, rerender } = renderInApp(chart("ws-a"));
    await expectLoadedImage(container, "Chart", "blob:");
    rerender(chart("ws-b"));

    await vi.waitFor(() =>
      expect(host.reads).toEqual([
        { cwd: "/repo/ws-a", path: "docs/chart.png" },
        { cwd: "/repo/ws-b", path: "docs/chart.png" },
      ]),
    );
  });

  it("opens a file to the side when the link menu asks for it", async () => {
    const serverId = "srv_ws_side";
    seedSessionHosts([serverId]);
    await connectHost(serverId, ["ws-a"]);

    renderInApp(
      <ToastApiProvider api={SILENT_TOAST}>
        <ActionRegistryProvider actions={actions} scopes={actionScopes}>
          <PluginInstallationProvider plugin={makePlugin(serverId)}>
            <Markdown workspace="ws-a">{SOURCE_MARKDOWN}</Markdown>
          </PluginInstallationProvider>
        </ActionRegistryProvider>
      </ToastApiProvider>,
    );

    await sourceLink().click({ button: "right" });
    await page.getByTestId("markdown-link-menu-open-to-side").click();

    await vi.waitFor(() => expect(sourcePane(serverId, "ws-a")).toBeDefined());
    expect(sourcePane(serverId, "ws-a")).not.toBe(DEFAULT_PANE_ID);
    await vi.waitFor(() => expect(shownWorkspaces).toEqual([{ serverId, workspaceId: "ws-a" }]));
  });

  it("opens a file to the side from the workspace on screen even when clicks do not", async () => {
    const serverId = "srv_ws_screen_side";
    seedSessionHosts([serverId]);
    await connectHost(serverId, ["ws-a"]);

    renderInApp(
      <ToastApiProvider api={SILENT_TOAST}>
        <ActionRegistryProvider actions={actions} scopes={actionScopes}>
          <WorkspaceOnScreen serverId={serverId} workspaceId="ws-a">
            <PluginInstallationProvider plugin={makePlugin(serverId)}>
              <Markdown workspace="ws-a">{SOURCE_MARKDOWN}</Markdown>
            </PluginInstallationProvider>
          </WorkspaceOnScreen>
        </ActionRegistryProvider>
      </ToastApiProvider>,
    );

    await sourceLink().click({ button: "right" });
    await page.getByTestId("markdown-link-menu-open-to-side").click();

    await vi.waitFor(() => expect(sourcePane(serverId, "ws-a")).toBeDefined());
    expect(sourcePane(serverId, "ws-a")).not.toBe(DEFAULT_PANE_ID);
  });

  it("opens a clicked file in the side pane when the user prefers chat files there", async () => {
    const serverId = "srv_ws_prefer_side";
    seedSessionHosts([serverId]);
    await connectHost(serverId, ["ws-a"]);
    await saveAppSettings({
      queryClient,
      updates: {
        openInSidePane: { ...DEFAULT_OPEN_IN_SIDE_PANE_PREFERENCES, chatFiles: true },
      },
    });

    renderInApp(
      <PluginInstallationProvider plugin={makePlugin(serverId)}>
        <Markdown workspace="ws-a">{SOURCE_MARKDOWN}</Markdown>
      </PluginInstallationProvider>,
    );
    await sourceLink().click();

    await vi.waitFor(() => expect(sourcePane(serverId, "ws-a")).toBeDefined());
    expect(sourcePane(serverId, "ws-a")).not.toBe(DEFAULT_PANE_ID);
  });
});
