import React, { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions, View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import type { AgentCapabilityFlags } from "@getpaseo/protocol/agent-types";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import type { UserMessageImageAttachment } from "@/types/stream";
import { UserMessage } from "./message";
import { createUserMessageExpansion } from "./user-message/expansion";
import { UserMessageExpansionContext } from "./user-message/expansion-context";
import { mouse, resizeTo } from "@/test/resize";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

const noop = () => {};
const toast = { show: () => noop, copied: noop, error: noop };
const queryClient = new QueryClient();
const expansion = createUserMessageExpansion();
const files: AgentAttachment[] = Array.from({ length: 6 }, (_, i) => ({
  type: "uploaded_file",
  id: `file-${i}`,
  fileName: `data_cached_2026-12-10T07-30-0${i}.csv`,
  mimeType: "text/csv",
  size: 10,
  path: `/tmp/file-${i}.csv`,
}));

const issues: AgentAttachment[] = [
  {
    type: "github_issue",
    mimeType: "application/github-issue",
    number: 12966,
    title: "The composer pushes the text field and Send out of reach with many attachments",
    url: "https://example.test/12966",
  },
  {
    type: "github_issue",
    mimeType: "application/github-issue",
    number: 12514,
    title: "Attachment pills overlap when a name is long enough to fill the row",
    url: "https://example.test/12514",
  },
];

function SentMessage({
  message,
  attachments,
  columnWidth,
}: {
  message: string;
  attachments: AgentAttachment[];
  columnWidth: number;
}) {
  const columnStyle = React.useMemo(() => ({ width: columnWidth }), [columnWidth]);
  return (
    <ViewportProvider>
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={toast}>
          <CoreRegistriesProvider>
            <View testID="column" style={columnStyle}>
              <UserMessageExpansionContext.Provider value={expansion}>
                <UserMessage
                  itemId="message-1"
                  serverId="server-1"
                  message={message}
                  attachments={attachments}
                  timestamp={0}
                />
              </UserMessageExpansionContext.Provider>
            </View>
          </CoreRegistriesProvider>
        </ToastApiProvider>
      </QueryClientProvider>
    </ViewportProvider>
  );
}

function bounds(testId: string): DOMRect {
  const found = container?.querySelector(`[data-testid="${testId}"]`);
  if (!found) throw new Error(`Nothing rendered as ${testId}`);
  return found.getBoundingClientRect();
}

/** A chat column `columnWidth` wide on a screen `viewportWidth` wide: a phone, or a split. */
async function mountSent(
  attachments: AgentAttachment[],
  { viewportWidth, columnWidth }: { viewportWidth: number; columnWidth: number },
) {
  await page.viewport(viewportWidth, 852);
  await expect.poll(() => Dimensions.get("window").width).toBe(viewportWidth);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() =>
    root?.render(
      <SentMessage message="Use these" attachments={attachments} columnWidth={columnWidth} />,
    ),
  );
}

const hasSummary = () => container?.querySelector('[data-testid="attachment-summary"]') !== null;
const hasChips = () => bounds("attachment-line").width > 0 && !hasSummary();

function expectInsideColumn(testId: string) {
  const column = bounds("column");
  const found = bounds(testId);
  expect(found.left).toBeGreaterThanOrEqual(column.left);
  expect(found.right).toBeLessThanOrEqual(column.right);
}

it("keeps a sent message's summary line inside the message column on a phone", async () => {
  await mountSent([...issues, ...files], { viewportWidth: 393, columnWidth: 361 });

  await expect.poll(hasSummary).toBe(true);
  expectInsideColumn("user-message");
  expectInsideColumn("attachment-summary");
});

it("shows a short pair as chips in a roomy chat and as a summary in a narrow one", async () => {
  const pair = files.slice(0, 2);
  await mountSent(pair, { viewportWidth: 1000, columnWidth: 700 });
  await expect.poll(hasChips).toBe(true);
  expect(bounds("attachment-line").height).toBe(28);
  expectInsideColumn("user-message");

  act(() => root?.render(<SentMessage message="Use these" attachments={pair} columnWidth={200} />));
  await expect.poll(hasSummary).toBe(true);
  expect(bounds("attachment-line").height).toBe(28);
  expectInsideColumn("user-message");
  expectInsideColumn("attachment-summary");
});

it.each([
  { name: "one attachment", attachments: files.slice(0, 1), summary: false },
  { name: "chips that fit", attachments: files.slice(0, 2), summary: false },
  { name: "a summary", attachments: [...issues, ...files], summary: true },
])(
  "does not commit React while a column resize leaves $name unchanged",
  async ({ attachments, summary }) => {
    const onCommit = vi.fn();
    await page.viewport(1200, 852);
    await expect.poll(() => Dimensions.get("window").width).toBe(1200);
    // The pointer outlives a test file. Left where the narrowing bubble arrives, it hovers the
    // message and commits, so park it outside the column.
    await mouse("mouseMoved", 1190, 840, 0);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    await act(async () =>
      root?.render(
        <Profiler id="message" onRender={onCommit}>
          <SentMessage message="Use these" attachments={attachments} columnWidth={720} />
        </Profiler>,
      ),
    );
    await expect.poll(summary ? hasSummary : hasChips).toBe(true);
    const column = container.querySelector<HTMLElement>('[data-testid="column"]');
    if (!column) throw new Error("Nothing rendered as column");
    await act(() => resizeTo(column, 720));
    onCommit.mockClear();

    // A sidebar drag narrows the chat a few pixels at a time.
    for (const width of [712, 704, 696, 688, 680]) {
      await act(() => resizeTo(column, width));
    }

    expect(onCommit).not.toHaveBeenCalled();
    expect(hasSummary()).toBe(summary);
    expectInsideColumn("user-message");
  },
);

it("names a sent workspace file without an extension by its name, not its path", async () => {
  const path = "src/config/nested/deployment/Dockerfile";
  const dockerfile: AgentAttachment = {
    type: "text",
    mimeType: "text/plain",
    title: "Dockerfile",
    text: `Workspace file: ${path}`,
  };
  await mountSent([dockerfile], { viewportWidth: 1000, columnWidth: 700 });

  await expect.poll(() => container?.textContent ?? "").toContain("Dockerfile");
  expect(container?.textContent).not.toContain("src/config");
  expect(bounds("attachment-line").height).toBe(28);
});

const REWIND_CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: true,
  supportsSessionPersistence: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: true,
  supportsRewindFiles: true,
  supportsRewindBoth: true,
};

function RewindablePlainMessage({
  queryClient: localQueryClient,
  client,
  attachments,
  images,
  isPending,
}: {
  queryClient: QueryClient;
  client: DaemonClient;
  attachments?: AgentAttachment[];
  images?: UserMessageImageAttachment[];
  isPending?: boolean;
}) {
  return (
    <ViewportProvider>
      <QueryClientProvider client={localQueryClient}>
        <ToastApiProvider api={toast}>
          <CoreRegistriesProvider>
            <UserMessageExpansionContext.Provider value={expansion}>
              <UserMessage
                itemId="message-plain"
                serverId="server-1"
                agentId="agent-1"
                messageId="msg-1"
                message={"Keep the original prompt.\n\nIncluding this line."}
                attachments={attachments}
                images={images}
                isPending={isPending}
                capabilities={REWIND_CAPABILITIES}
                client={client}
                timestamp={0}
              />
            </UserMessageExpansionContext.Provider>
          </CoreRegistriesProvider>
        </ToastApiProvider>
      </QueryClientProvider>
    </ViewportProvider>
  );
}

function createRewindClient(
  rewindAgent: DaemonClient["rewindAgent"],
  sendAgentMessage?: DaemonClient["sendAgentMessage"],
): DaemonClient {
  return {
    rewindAgent,
    sendAgentMessage,
    getLastServerInfoMessage: () => ({ features: { uploadedImageAttachments: true } }),
  } as unknown as DaemonClient;
}

it("retries the original message and attachments without rewinding", async () => {
  const sendAgentMessage = vi.fn<DaemonClient["sendAgentMessage"]>();
  const rewindAgent = vi.fn();
  const client = createRewindClient(rewindAgent, sendAgentMessage);
  const attachment = files.slice(0, 1);
  const image = {
    id: "image-1",
    fileName: "diagram.png",
    mimeType: "image/png",
    size: 10,
    path: "/tmp/uploads/diagram.png",
  };
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  const render = (isPending: boolean) =>
    act(() => {
      root?.render(
        <RewindablePlainMessage
          queryClient={queryClient}
          client={client}
          attachments={attachment}
          images={[{ ...image, storageType: "daemon-upload" }]}
          isPending={isPending}
        />,
      );
    });
  render(true);
  expect(container.querySelector('[data-testid="retry-user-message"]')).toBeNull();
  render(false);
  const actions = container.querySelector('[data-testid="user-message-trailing-row"]')!;
  const rewind = actions.querySelector('[data-testid="rewind-menu-trigger"]')!;
  const retry = actions.querySelector<HTMLElement>('[data-testid="retry-user-message"]');
  expect(retry).not.toBeNull();
  expect(retry?.getAttribute("aria-label")).toBe("Retry message");
  expect(rewind.compareDocumentPosition(retry!)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  await act(async () => {
    retry!.click();
    retry!.click();
  });
  expect(sendAgentMessage.mock.calls).toEqual([
    [
      "agent-1",
      "Keep the original prompt.\n\nIncluding this line.",
      {
        activeTurnBehavior: "queue",
        attachments: [...attachment, { ...image, type: "uploaded_file", role: "image" }],
      },
    ],
  ]);
  expect(rewindAgent).not.toHaveBeenCalled();
});

it("skips attachment ruler measurement and rewind mutation subscriptions on plain rows, and lazy-mounts the rewind menu on press", async () => {
  // Positive control: a message with attachments mounts the width-measuring ruler.
  await mountSent(files.slice(0, 1), { viewportWidth: 393, columnWidth: 361 });
  expect(container?.querySelector('[data-testid="user-message-attachment-ruler"]')).not.toBeNull();
  act(() => root?.unmount());
  container?.remove();

  const localQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const mutationSubscribeSpy = vi.spyOn(localQueryClient.getMutationCache(), "subscribe");
  let resolveRewind: (() => void) | null = null;
  const rewindAgent = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveRewind = resolve;
      }),
  );
  const client = createRewindClient(rewindAgent as unknown as DaemonClient["rewindAgent"]);

  try {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() => {
      root?.render(<RewindablePlainMessage queryClient={localQueryClient} client={client} />);
    });

    // No attachment width ruler and no rewind mutation observer while the menu is closed.
    expect(container.querySelector('[data-testid="user-message-attachment-ruler"]')).toBeNull();
    expect(mutationSubscribeSpy).not.toHaveBeenCalled();
    expect(document.querySelector('[data-testid="rewind-menu-content"]')).toBeNull();

    // Opening the rewind menu mounts the popover; clicking its backdrop dismisses an idle menu.
    const trigger = document.querySelector<HTMLElement>('[data-testid="rewind-menu-trigger"]');
    expect(trigger).not.toBeNull();
    act(() => trigger!.click());

    await expect
      .poll(() => document.querySelector('[data-testid="rewind-menu-content"]'))
      .not.toBeNull();
    expect(mutationSubscribeSpy).toHaveBeenCalled();

    const idleBackdrop = document.querySelector<HTMLElement>(
      '[data-testid="rewind-menu-content-backdrop"]',
    );
    expect(idleBackdrop).not.toBeNull();
    act(() => idleBackdrop!.click());
    await expect
      .poll(() => document.querySelector('[data-testid="rewind-menu-content"]'))
      .toBeNull();

    // Reopen and start rewind: locks open while pending until resolved.
    act(() => trigger!.click());
    await expect
      .poll(() => document.querySelector('[data-testid="rewind-menu-content"]'))
      .not.toBeNull();

    const conversationItem = document.querySelector<HTMLElement>(
      '[data-testid="rewind-menu-conversation"]',
    );
    expect(conversationItem).not.toBeNull();
    act(() => conversationItem!.click());
    await expect.poll(() => rewindAgent.mock.calls).toEqual([["agent-1", "msg-1", "conversation"]]);

    const pendingBackdrop = document.querySelector<HTMLElement>(
      '[data-testid="rewind-menu-content-backdrop"]',
    );
    expect(pendingBackdrop).not.toBeNull();
    act(() => pendingBackdrop!.click());
    expect(document.querySelector('[data-testid="rewind-menu-content"]')).not.toBeNull();

    await act(async () => {
      resolveRewind?.();
      await Promise.resolve();
    });

    await expect
      .poll(() => document.querySelector('[data-testid="rewind-menu-content"]'))
      .toBeNull();
  } finally {
    mutationSubscribeSpy.mockRestore();
  }
});
