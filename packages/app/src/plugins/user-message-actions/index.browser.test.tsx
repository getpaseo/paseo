import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createPaseoApi } from "@getpaseo/client";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { PortalProvider } from "@gorhom/portal";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { PluginUserMessageActionContribution } from "@getpaseo/plugin/client";
import { PluginTranslationRuntime } from "@getpaseo/plugin/client/host";
import { UserMessage } from "@/components/message";
import { createUserMessageExpansion } from "@/components/user-message/expansion";
import { UserMessageExpansionContext } from "@/components/user-message/expansion-context";
import type { ToastApi } from "@/components/toast-host";
import { FloatingPanelPortalHost } from "@/components/ui/floating-panel-portal";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { useSessionStore } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { agent as agentFixture, workspace as workspaceFixture } from "../client-state/fixtures";
import { connectedPluginHosts } from "../client-state/connected-hosts";
import { emptyPluginContributions } from "../empty-contributions";
import { pluginRegistry } from "../registry";
import type { InstalledPlugin } from "../types";
import { toPluginUserMessage } from ".";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SENT_AT = Date.parse("2026-01-02T03:04:05Z");
const AUTHOR = { accountId: "account-1", label: "Dana" };
const expansion = createUserMessageExpansion();
const mounted: { root: Root; container: HTMLDivElement }[] = [];

function mount(node: ReactNode, toast: ToastApi): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <PortalProvider>
          <CoreRegistriesProvider>
            <ToastApiProvider api={toast}>
              <UserMessageExpansionContext.Provider value={expansion}>
                {node}
              </UserMessageExpansionContext.Provider>
              <FloatingPanelPortalHost />
            </ToastApiProvider>
          </CoreRegistriesProvider>
        </PortalProvider>
      </QueryClientProvider>,
    ),
  );
  mounted.push({ root, container });
  return container;
}

function makePlugin(
  id: string,
  serverId: string,
  userMessageActions: PluginUserMessageActionContribution[],
): InstalledPlugin {
  return {
    ...emptyPluginContributions(),
    lifetime: new AbortController(),
    locale: "en",
    i18n: new PluginTranslationRuntime({ getLocale: () => "en", subscribe: () => () => {} }),
    id,
    serverId,
    clientBundle: "bundle",
    queryClient: new QueryClient(),
    paseo: createPaseoApi(
      new DaemonClient({
        url: "ws://127.0.0.1:1",
        clientId: `user-message-actions-test-${id}`,
        reconnect: { enabled: false },
      }),
    ),
    invoke: async () => undefined,
    subscribe: () => {
      throw new Error("Subscriptions are not used here");
    },
    cleanup: () => undefined,
    userMessageActions,
  };
}

function install(plugins: InstalledPlugin[]) {
  vi.spyOn(pluginRegistry, "getSnapshot").mockReturnValue(plugins);
  vi.spyOn(pluginRegistry, "subscribe").mockImplementation(() => () => {});
}

function makeToast(): ToastApi {
  return { show: vi.fn(), error: vi.fn() } as unknown as ToastApi;
}

function action(
  overrides: Partial<PluginUserMessageActionContribution> = {},
): PluginUserMessageActionContribution {
  return { id: "edit", title: "Edit", icon: "Pencil", onPress: () => {}, ...overrides };
}

function message(props: Partial<React.ComponentProps<typeof UserMessage>> = {}) {
  return (
    <UserMessage
      itemId="item-1"
      serverId="host-a"
      agentId="agent-1"
      messageId="message-1"
      clientMessageId="client-1"
      stampedAuthor={AUTHOR}
      message="Deploy to staging"
      timestamp={SENT_AT}
      {...props}
    />
  );
}

function buttons(container: HTMLElement): string[] {
  return Array.from(
    container.querySelectorAll('[data-testid^="user-message-action-"]'),
    (button) => button.getAttribute("aria-label") ?? "",
  );
}

async function hover() {
  await page.getByText("Deploy to staging").first().hover();
}

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await page.viewport(1280, 900);
  vi.spyOn(connectedPluginHosts, "getSnapshot").mockReturnValue(["host-a"]);
  useSessionStore.getState().initializeSession("host-a", null);
  seedSessionWorkspaces("host-a", new Map([[workspaceFixture.id, workspaceFixture]]));
  useSessionStore
    .getState()
    .setAgents(
      "host-a",
      new Map([["agent-1", { ...agentFixture, serverId: "host-a", id: "agent-1" }]]),
    );
});

afterEach(() => {
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  useSessionStore.setState({ sessions: {} });
  vi.restoreAllMocks();
});

describe("user message actions", () => {
  it("shows the host's plugin buttons with the row, before Paseo's own, and asks nothing before that", async () => {
    const isVisible = vi.fn(() => true);
    install([
      makePlugin("one", "host-a", [action({ isVisible }), action({ id: "bin", title: "Remove" })]),
      makePlugin("two", "host-a", [action({ id: "star", title: "Star" })]),
      makePlugin("elsewhere", "host-b", [action({ title: "Other host" })]),
    ]);
    const container = mount(message(), makeToast());
    expect(buttons(container)).toEqual([]);
    expect(isVisible).not.toHaveBeenCalled();

    await hover();
    await expect.poll(() => buttons(container)).toEqual(["Edit", "Remove", "Star"]);
    const row = container.querySelector('[data-testid="user-message-trailing-row"]');
    const names = Array.from(row?.querySelectorAll("[aria-label]") ?? [], (element) =>
      element.getAttribute("aria-label"),
    );
    expect(names.slice(0, 3)).toEqual(["Edit", "Remove", "Star"]);
    expect(names.length).toBeGreaterThan(3);
    expect(isVisible).toHaveBeenCalledWith({
      agentId: "agent-1",
      message: {
        messageId: "message-1",
        clientMessageId: "client-1",
        text: "Deploy to staging",
        fileNames: [],
        sentAt: new Date(SENT_AT),
        author: AUTHOR,
      },
    });
  });

  it("names the pictures and files that came with the message", () => {
    const sent = toPluginUserMessage({
      messageId: "message-1",
      clientMessageId: undefined,
      text: "",
      images: [
        {
          id: "a",
          mimeType: "image/png",
          storageType: "web-indexeddb",
          storageKey: "a",
          fileName: "cart.png",
          createdAt: 1,
        },
        {
          id: "b",
          mimeType: "image/png",
          storageType: "web-indexeddb",
          storageKey: "b",
          createdAt: 1,
        },
      ],
      attachments: [
        {
          type: "uploaded_file",
          id: "c",
          fileName: "log.txt",
          mimeType: "text/plain",
          size: 1,
          path: "/tmp/log.txt",
        },
        { type: "text", mimeType: "text/plain", title: "Notes", text: "x" },
        {
          type: "review",
          mimeType: "application/paseo-review",
          cwd: "/tmp",
          mode: "base",
          comments: [],
        },
      ],
      timestamp: SENT_AT,
      author: undefined,
    });
    expect(sent.fileNames).toEqual(["cart.png", "image", "log.txt", "Notes", "review"]);
  });

  it("always shows them on a compact screen", async () => {
    await page.viewport(390, 844);
    install([makePlugin("one", "host-a", [action()])]);
    const container = mount(message(), makeToast());
    await expect.poll(() => buttons(container)).toEqual(["Edit"]);
  });

  it("leaves out a declined action and one whose isVisible throws", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    install([
      makePlugin("one", "host-a", [
        action({ id: "no", title: "No", isVisible: () => false }),
        action({
          id: "broken",
          title: "Broken",
          isVisible: () => {
            throw new Error("broken");
          },
        }),
        action(),
      ]),
    ]);
    const container = mount(message(), makeToast());
    await hover();
    await expect.poll(() => buttons(container)).toEqual(["Edit"]);
  });

  it("gives nothing to a message on its way, without an ID, or from another agent", async () => {
    install([makePlugin("one", "host-a", [action()])]);
    const sender = { agentId: "agent-2", title: "Other", workspaceId: null } as never;
    for (const props of [{ isPending: true }, { messageId: undefined }, { sender }]) {
      const container = mount(message(props), makeToast());
      await hover();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(buttons(container)).toEqual([]);
      const entry = mounted.pop();
      act(() => entry?.root.unmount());
      entry?.container.remove();
    }
  });

  it("runs once per press with the agent and the message, and shows an error as a toast", async () => {
    let fail: (error: Error) => void = () => {};
    const onPress = vi.fn<PluginUserMessageActionContribution["onPress"]>(
      () => new Promise<void>((_resolve, reject) => (fail = reject)),
    );
    install([makePlugin("one", "host-a", [action({ onPress })])]);
    const toast = makeToast();
    const container = mount(message(), toast);
    await hover();
    await expect.poll(() => buttons(container)).toEqual(["Edit"]);
    const button = container.querySelector<HTMLElement>(
      '[data-testid="user-message-action-one-edit"]',
    );
    act(() => button?.click());
    act(() => button?.click());
    expect(onPress).toHaveBeenCalledTimes(1);
    const context = onPress.mock.calls[0]?.[0];
    expect(context?.agent.id).toBe("agent-1");
    expect(context?.message.messageId).toBe("message-1");
    await act(async () => fail(new Error("Could not edit")));
    expect(toast.error).toHaveBeenCalledWith("Could not edit");
    act(() => button?.click());
    expect(onPress).toHaveBeenCalledTimes(2);
  });
});
