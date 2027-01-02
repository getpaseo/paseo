import React, { act } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { __setAttachmentStoreForTests } from "@/attachments/store";
import type { AttachmentMetadata, AttachmentStore } from "@/attachments/types";
import { CommandCenterProvider } from "@/command-center/provider";
import { Composer } from "@/composer";
import { ComposerKeyboardScopeProvider } from "@/composer/keyboard-scope";
import type { ComposerTextSource } from "@/composer/text-source";
import type { ImageAttachment, TextReplacement } from "@/composer/types";
import { ToastProvider } from "@/contexts/toast-context";
import { createCoreRegistries } from "@/core-actions";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { queryClient } from "@/data/query-client";
import { PointerCapabilitiesProvider } from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { catalogFixture } from "@/plugins/catalog-fixture";
import { pluginExecutionApprovals } from "@/plugins/execution-approval";
import { pluginRegistry } from "@/plugins/registry";
import { createHostServerChannel } from "@/plugins/server-channel";
import { getHostRuntimeStore, type HostRuntimeConnectionStatus } from "@/runtime/host-runtime";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { useSessionStore } from "@/stores/session-store";
import { createConnectedHostClient, createHostConnection } from "@/test/connected-host";
import {
  seedRuntimeWorkspaces,
  seedSessionHostClient,
  seedSessionHosts,
} from "@/test/seed-session";
import { FINE_POINTER_SOURCE } from "@/test/toolbar-chrome";
import { workspaceRef } from "@/workspace/ref";
import { MessageInput, type AttachmentMenuItem } from "./input/input";

vi.stubGlobal("React", React);

const SERVER_ID = "srv-offline-attach";
const WORKSPACE = workspaceRef(SERVER_ID, "ws-offline");
const DIRECTORY = "/repo";
const PLUGIN_ID = "offline-attach-plugin";
const DICTATION_TARGET = { key: "agent-offline", sendsTo: "agent-offline", open: null };
const EMPTY_REPLACEMENT: TextReplacement = {
  kind: "initial",
  key: "initial:0",
  documentKey: "initial",
  text: "",
};
const EMPTY_ATTACHMENTS: [] = [];
const EMPTY_TEXT_SOURCE: ComposerTextSource = {
  getSnapshot: () => "",
  subscribe: () => () => {},
};
const NOOP = () => {};
const EMPTY_MENU_ITEMS: AttachmentMenuItem[] = [];
const GET_EMPTY_MENU_ITEMS = () => EMPTY_MENU_ITEMS;
const ZERO_REVISION = () => 0;

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeAttachmentStore(
  onSave: (input: { mimeType?: string; fileName?: string | null }) => Promise<AttachmentMetadata>,
): AttachmentStore {
  return {
    storageType: "web-indexeddb",
    save: async (input) => onSave(input),
    find: async () => null,
    resolvePreviewUrl: async () => "blob:preview",
    readBytes: async () => new Uint8Array(),
    encodeBase64: async () => "",
    delete: async () => {},
    garbageCollect: async () => {},
  };
}

function fakeMetadata(id: string, fileName = "pasted.png"): AttachmentMetadata {
  return {
    id,
    mimeType: "image/png",
    storageType: "web-indexeddb",
    storageKey: id,
    fileName,
    byteSize: 4,
    createdAt: 1,
  };
}

function dispatchImagePaste(target: HTMLElement, fileName = "pasted.png"): void {
  const file = new File([new Uint8Array([137, 80, 78, 71])], fileName, { type: "image/png" });
  const clipboardData = new DataTransfer();
  clipboardData.items.add(file);
  const event = new ClipboardEvent("paste", {
    clipboardData,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(event);
  });
}

async function seedComposerHost(options: {
  initialStatus: HostRuntimeConnectionStatus;
  searchForge?: ReturnType<typeof createConnectedHostClient>["searchForge"];
  uploadFile?: ReturnType<typeof createConnectedHostClient>["uploadFile"];
  withPlugin?: boolean;
}) {
  const connection = createHostConnection();
  const features = {
    forgeSearch: true,
    checkoutPrStatus: true,
    fileUpload: true,
  };
  const client = createConnectedHostClient({
    serverId: SERVER_ID,
    connection,
    features,
    answers: {
      ...(options.searchForge ? { searchForge: options.searchForge } : {}),
      ...(options.uploadFile ? { uploadFile: options.uploadFile } : {}),
      getCheckoutStatus: async (cwd) => ({
        cwd,
        isGit: true,
        isPaseoOwnedWorktree: false,
        repoRoot: DIRECTORY,
        mainRepoRoot: DIRECTORY,
        currentBranch: "main",
        isDirty: false,
        baseRef: "main",
        aheadBehind: null,
        aheadOfOrigin: null,
        behindOfOrigin: null,
        hasRemote: true,
        remoteUrl: "https://github.com/acme/paseo.git",
        error: null,
        requestId: "checkout",
      }),
    },
  });
  await seedSessionHostClient(SERVER_ID, client);
  if (options.initialStatus !== "online") {
    act(() => {
      connection.disconnect();
    });
    await vi.waitFor(() => {
      expect(getHostRuntimeStore().getSnapshot(SERVER_ID)?.connectionStatus).not.toBe("online");
    });
  } else {
    await vi.waitFor(() => {
      expect(getHostRuntimeStore().getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
    });
  }
  const session = useSessionStore.getState();
  session.initializeSession(SERVER_ID, client);
  session.updateSessionServerInfo(SERVER_ID, {
    serverId: SERVER_ID,
    hostname: "host",
    version: "0.23.3",
    features,
  });
  seedRuntimeWorkspaces(
    SERVER_ID,
    new Map([
      [
        WORKSPACE.workspaceId,
        {
          id: WORKSPACE.workspaceId,
          name: "Workspace",
          projectId: "project",
          projectDisplayName: "repo",
          projectRootPath: DIRECTORY,
          workspaceDirectory: DIRECTORY,
          projectKind: "git",
          workspaceKind: "local_checkout",
          status: "done",
          statusEnteredAt: null,
          createdAt: null,
          lastUserMessageAt: null,
          archivingAt: null,
          diffStat: null,
          scripts: [],
        },
      ],
    ]),
  );

  if (options.withPlugin) {
    const channel = createHostServerChannel(getHostRuntimeStore(), SERVER_ID);
    pluginExecutionApprovals.setDecision(SERVER_ID, PLUGIN_ID, "approved");
    pluginRegistry.installCatalog(
      SERVER_ID,
      [
        catalogFixture({
          id: PLUGIN_ID,
          requirements: { paseo: ">=0.8.0" },
          clientBundle: `(function(require) {
            const { defineRpc } = require("@getpaseo/plugin");
            const { z } = require("zod");
            const search = defineRpc({
              name: "issues.search",
              input: z.object({ query: z.string() }),
              output: z.object({ items: z.array(z.unknown()) }),
            });
            return { default: function(plugin) {
              plugin.addAttachmentSource({
                id: "issues",
                title: "Issues",
                icon: "Blocks",
                search,
                pickerTitle: "Attach issue",
                searchPlaceholder: "Search issues",
              });
              return function() {};
            }};
          })`,
        }),
      ],
      { client, channel, audio: { play: async () => 0 } },
    );
  }

  return { client, connection };
}

function renderMessageInput(props: {
  client: ReturnType<typeof createConnectedHostClient> | null;
  disabled?: boolean;
  onAddImages?: (images: ImageAttachment[]) => void;
  getAttachmentMenuItems?: () => AttachmentMenuItem[];
}) {
  return (
    <I18nextProvider i18n={i18n}>
      <CoreRegistriesProvider>
        <ViewportProvider>
          <ToastProvider>
            <PointerCapabilitiesProvider value={FINE_POINTER_SOURCE}>
              <ComposerKeyboardScopeProvider isPaneFocused isActiveComposer isCommandCenterTarget>
                <MessageInput
                  value=""
                  onChangeText={NOOP}
                  onSubmit={NOOP}
                  onAddImages={props.onAddImages}
                  attachments={EMPTY_ATTACHMENTS}
                  cwd={DIRECTORY}
                  getAttachmentMenuItems={props.getAttachmentMenuItems ?? GET_EMPTY_MENU_ITEMS}
                  client={props.client}
                  disabled={props.disabled}
                  defaultSendBehavior="interrupt"
                  sendShortcut="enter"
                  dictationTarget={DICTATION_TARGET}
                  muteAudioWhileDictating={false}
                  textReplacement={EMPTY_REPLACEMENT}
                />
              </ComposerKeyboardScopeProvider>
            </PointerCapabilitiesProvider>
          </ToastProvider>
        </ViewportProvider>
      </CoreRegistriesProvider>
    </I18nextProvider>
  );
}

function renderComposer() {
  return (
    <QueryClientProvider client={queryClient}>
      <I18nextProvider i18n={i18n}>
        <ToastProvider>
          <CoreRegistriesProvider registries={createCoreRegistries()}>
            <CommandCenterProvider>
              <KeyboardShiftProvider>
                <Composer
                  serverId={SERVER_ID}
                  agentId="agent-offline"
                  dictationTarget={DICTATION_TARGET}
                  workspaceId={WORKSPACE.workspaceId}
                  isPaneFocused
                  textSource={EMPTY_TEXT_SOURCE}
                  onChangeText={NOOP}
                  textReplacement={EMPTY_REPLACEMENT}
                  attachments={EMPTY_ATTACHMENTS}
                  onChangeAttachments={NOOP}
                  cwd={DIRECTORY}
                  getDraftRevision={ZERO_REVISION}
                  clearDraft={NOOP}
                  isCompactLayout={false}
                />
              </KeyboardShiftProvider>
            </CommandCenterProvider>
          </CoreRegistriesProvider>
        </ToastProvider>
      </I18nextProvider>
    </QueryClientProvider>
  );
}

beforeEach(async () => {
  if (!i18n.isInitialized) {
    await i18n.init();
  }
  await i18n.changeLanguage("en");
  await page.viewport(1280, 800);
});

afterEach(() => {
  cleanup();
  __setAttachmentStoreForTests(null);
  pluginRegistry.removeHost(SERVER_ID);
  pluginExecutionApprovals.clearHost(SERVER_ID);
  seedSessionHosts([]);
  useSessionStore.getState().clearSession(SERVER_ID);
  queryClient.clear();
  vi.restoreAllMocks();
});

describe("MessageInput offline attachment trigger and paste", () => {
  it("opens the attachment menu while disconnected, forwards description/tone, and respects disabled", async () => {
    const connection = createHostConnection();
    connection.disconnect();
    const disconnectedClient = createConnectedHostClient({
      serverId: SERVER_ID,
      connection,
    });
    const onSelectEnabled = vi.fn();
    const onSelectDisabled = vi.fn();
    const getItems = () => [
      {
        id: "local",
        label: "Add image",
        description: "Available offline",
        onSelect: onSelectEnabled,
      },
      {
        id: "online",
        label: "Upload file",
        disabled: true,
        description: "Host is disconnected",
        descriptionTone: "warning" as const,
        onSelect: onSelectDisabled,
      },
    ];

    const view = render(
      renderMessageInput({
        client: disconnectedClient,
        getAttachmentMenuItems: getItems,
      }),
    );

    const attachButton = page.getByTestId("message-input-attach-button");
    await expect.element(attachButton).toBeEnabled();
    await attachButton.click();

    await expect.element(page.getByTestId("message-input-attachment-menu")).toBeVisible();
    const localItem = document.querySelector<HTMLElement>(
      '[data-testid="message-input-attachment-menu-item-local"]',
    );
    const onlineItem = document.querySelector<HTMLElement>(
      '[data-testid="message-input-attachment-menu-item-online"]',
    );
    expect(localItem).not.toBeNull();
    expect(onlineItem).not.toBeNull();
    expect(onlineItem?.getAttribute("data-menu-disabled")).toBe("true");
    expect(localItem?.textContent).toContain("Available offline");
    expect(onlineItem?.textContent).toContain("Host is disconnected");

    const localDescription = Array.from(localItem!.querySelectorAll("*")).find(
      (el) => el.childElementCount === 0 && el.textContent === "Available offline",
    );
    const onlineDescription = Array.from(onlineItem!.querySelectorAll("*")).find(
      (el) => el.childElementCount === 0 && el.textContent === "Host is disconnected",
    );
    expect(localDescription).toBeTruthy();
    expect(onlineDescription).toBeTruthy();
    expect(getComputedStyle(onlineDescription!).color).not.toBe(
      getComputedStyle(localDescription!).color,
    );

    await page.getByTestId("message-input-attachment-menu-item-local").click();
    expect(onSelectEnabled).toHaveBeenCalledTimes(1);
    expect(onSelectDisabled).not.toHaveBeenCalled();

    view.rerender(
      renderMessageInput({
        client: disconnectedClient,
        disabled: true,
        getAttachmentMenuItems: getItems,
      }),
    );
    await expect.element(attachButton).toBeDisabled();
  });

  it("persists a pasted web image blob while disconnected and survives reconnect mid-paste", async () => {
    const saveStarted = createDeferred<void>();
    const saveResult = createDeferred<AttachmentMetadata>();
    __setAttachmentStoreForTests(
      createFakeAttachmentStore(async () => {
        saveStarted.resolve();
        return saveResult.promise;
      }),
    );

    const connection = createHostConnection();
    connection.disconnect();
    const client = createConnectedHostClient({
      serverId: SERVER_ID,
      connection,
    });
    const onAddImages = vi.fn();

    const view = render(renderMessageInput({ client, onAddImages }));
    const textbox = document.querySelector<HTMLElement>('[role="textbox"]');
    expect(textbox).not.toBeNull();

    dispatchImagePaste(textbox!, "offline-shot.png");
    await saveStarted.promise;

    // Flip connection from disconnected -> connected while the async image read is in flight.
    act(() => {
      connection.reconnect();
    });
    view.rerender(renderMessageInput({ client, onAddImages }));

    saveResult.resolve(fakeMetadata("att-offline-1", "offline-shot.png"));
    await vi.waitFor(() => {
      expect(onAddImages).toHaveBeenCalledTimes(1);
    });
    expect(onAddImages.mock.calls[0]?.[0]?.[0]?.id).toBe("att-offline-1");
  });
});

describe("Composer offline attachment menu and pickers", () => {
  it("keeps local image action enabled and disables online-only actions with offline hint", async () => {
    await seedComposerHost({ initialStatus: "offline", withPlugin: true });
    render(renderComposer());

    const attachButton = page.getByTestId("message-input-attach-button");
    await expect.element(attachButton).toBeEnabled();
    await attachButton.click();

    await expect.element(page.getByTestId("message-input-attachment-menu")).toBeVisible();

    const imageItem = document.querySelector<HTMLElement>(
      '[data-testid="message-input-attachment-menu-item-image"]',
    );
    const githubItem = document.querySelector<HTMLElement>(
      '[data-testid="message-input-attachment-menu-item-github"]',
    );
    const fileItem = document.querySelector<HTMLElement>(
      '[data-testid="message-input-attachment-menu-item-file"]',
    );
    const pluginItem = document.querySelector<HTMLElement>(
      `[data-testid="message-input-attachment-menu-item-plugin:${PLUGIN_ID}/issues"]`,
    );

    expect(imageItem).not.toBeNull();
    expect(imageItem?.getAttribute("data-menu-disabled")).not.toBe("true");

    for (const item of [githubItem, fileItem, pluginItem]) {
      expect(item).not.toBeNull();
      expect(item?.getAttribute("data-menu-disabled")).toBe("true");
      expect(item?.textContent).toContain("Host is disconnected");
    }
  });

  it("toasts Host is disconnected and skips file picker/upload when disconnecting with menu open", async () => {
    const uploadFile = vi.fn(async () => ({
      requestId: "up-1",
      file: {
        type: "uploaded_file" as const,
        id: "up-1",
        fileName: "a.txt",
        mimeType: "text/plain",
        size: 1,
        path: "/tmp/a.txt",
      },
      error: null,
    }));
    const { connection } = await seedComposerHost({ initialStatus: "online", uploadFile });
    const inputClickSpy = vi.spyOn(HTMLInputElement.prototype, "click");
    render(renderComposer());

    await page.getByTestId("message-input-attach-button").click();
    await expect.element(page.getByTestId("message-input-attachment-menu")).toBeVisible();

    // Disconnect after the menu was built online, exercising handlePickFile's guard.
    act(() => {
      connection.disconnect();
    });
    await vi.waitFor(() => {
      expect(getHostRuntimeStore().getSnapshot(SERVER_ID)?.connectionStatus).not.toBe("online");
    });

    await page.getByTestId("message-input-attachment-menu-item-file").click();
    await expect
      .element(page.getByTestId("app-toast-message"))
      .toHaveTextContent("Host is disconnected");
    expect(inputClickSpy).not.toHaveBeenCalled();
    expect(uploadFile).not.toHaveBeenCalled();
  });

  it("shows Host is disconnected in the GitHub picker when offline with no cached items", async () => {
    const searchForge = vi.fn(async () => ({
      items: [],
      authState: "authenticated" as const,
      error: null,
      requestId: "req-empty",
    }));
    const { connection } = await seedComposerHost({ initialStatus: "online", searchForge });
    render(renderComposer());

    await page.getByTestId("message-input-attach-button").click();
    await page.getByTestId("message-input-attachment-menu-item-github").click();

    await expect
      .element(page.getByTestId("combobox-empty-text"))
      .toHaveTextContent("No results found.");

    act(() => {
      connection.disconnect();
    });
    await vi.waitFor(() => {
      expect(getHostRuntimeStore().getSnapshot(SERVER_ID)?.connectionStatus).not.toBe("online");
    });

    await expect
      .element(page.getByTestId("combobox-empty-text"))
      .toHaveTextContent("Host is disconnected");
  });
});
