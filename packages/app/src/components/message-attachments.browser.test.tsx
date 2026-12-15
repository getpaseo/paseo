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
import { UserMessage } from "./message";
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
const columnStyle = { width: 361 };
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
}: {
  message: string;
  attachments: AgentAttachment[];
}) {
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

async function mountSent(attachments: AgentAttachment[]) {
  await page.viewport(393, 852);
  await expect.poll(() => Dimensions.get("window").width).toBe(393);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() => root?.render(<SentMessage message="Use these" attachments={attachments} />));
}

function expectInsideColumn(testId: string) {
  const column = bounds("column");
  const found = bounds(testId);
  expect(found.left).toBeGreaterThanOrEqual(column.left);
  expect(found.right).toBeLessThanOrEqual(column.right);
}

it("keeps a sent message's summary line inside the message column on a phone", async () => {
  await mountSent([...issues, ...files]);

  await expect
    .poll(() => container?.querySelector('[data-testid="attachment-summary"]'))
    .not.toBeNull();
  expectInsideColumn("user-message");
  expectInsideColumn("attachment-summary");
});
