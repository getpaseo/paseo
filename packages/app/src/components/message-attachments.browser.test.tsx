import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Dimensions, View } from "react-native";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { AgentAttachment } from "@getpaseo/protocol/messages";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { ChatTimingContext } from "@/appearance/chat-timing";
import { AssistantTurnFooter, UserMessage } from "./message";
import { createUserMessageExpansion } from "./user-message/expansion";
import { UserMessageExpansionContext } from "./user-message/expansion-context";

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

const modes = ["always", "hover", "never"] as const;
const timingCases = modes.flatMap((promptTimestamp) =>
  modes.flatMap((agentCompletionTimestamp) =>
    [true, false].map((agentExecutionDuration) => ({
      promptTimestamp,
      agentCompletionTimestamp,
      agentExecutionDuration,
    })),
  ),
);
it.each(timingCases)(
  "renders attachments and actions with $promptTimestamp prompts, $agentCompletionTimestamp completions and duration $agentExecutionDuration",
  async (timing) => {
    const { promptTimestamp, agentCompletionTimestamp, agentExecutionDuration } = timing;
    const completedAt = new Date(2026, 4, 14, 9, 4, 48);
    await page.viewport(1280, 852);
    await expect.poll(() => Dimensions.get("window").width).toBe(1280);
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    act(() =>
      root?.render(
        <ChatTimingContext.Provider value={timing}>
          <SentMessage message="Use these" attachments={files} columnWidth={880} />
          <AssistantTurnFooter completedAt={completedAt} durationMs={205000} />
        </ChatTimingContext.Provider>,
      ),
    );
    const stamp = container.querySelector('[data-testid="user-message-timestamp"]');
    expect(Boolean(stamp)).toBe(promptTimestamp !== "never");
    const row = container.querySelector('[data-testid="user-message-trailing-row"]');
    expect(getComputedStyle(row!).opacity).toBe(promptTimestamp === "always" ? "1" : "0");
    expect(row?.querySelector('[aria-label="Copy message"]')).toBeTruthy();
    expect(container.querySelector('[data-testid="attachment-line"]')).toBeTruthy();
    const label =
      container.querySelector('[data-testid="turn-footer-timing-label"]')?.textContent ?? "";
    expect(label.includes("3m 25s")).toBe(agentExecutionDuration);
    expect(label.includes(":04:48")).toBe(agentCompletionTimestamp === "always");
    expect(label.includes(" · ")).toBe(
      agentCompletionTimestamp === "always" && agentExecutionDuration,
    );
  },
);
