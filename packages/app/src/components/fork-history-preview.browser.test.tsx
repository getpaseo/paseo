import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { i18n } from "@/i18n/i18next";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import type { StreamItem } from "@/types/stream";
import { ForkHistoryPreview } from "./fork-history-preview";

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
  vi.unstubAllGlobals();
});

const noop = () => {};
const toast = { show: () => noop, copied: noop, error: noop };
const queryClient = new QueryClient();
const items: StreamItem[] = [
  {
    kind: "user_message",
    id: "user-1",
    text: "Where does the scroll anchor live?",
    timestamp: new Date(0),
  },
  {
    kind: "assistant_message",
    id: "reply-1",
    text: "In the stream viewport.",
    timestamp: new Date(0),
  },
];

// The new-workspace screen renders the preview outside any agent stream, so nothing above it
// provides the user message expansion context the agent stream normally supplies.
it("renders inherited user messages without an agent stream around it", async () => {
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
  act(() =>
    root?.render(
      <ViewportProvider>
        <QueryClientProvider client={queryClient}>
          <ToastApiProvider api={toast}>
            <CoreRegistriesProvider>
              <ForkHistoryPreview serverId="server-1" items={items} />
            </CoreRegistriesProvider>
          </ToastApiProvider>
        </QueryClientProvider>
      </ViewportProvider>,
    ),
  );

  expect(container.querySelector('[data-testid="fork-history-preview"]')).not.toBeNull();
  expect(container.textContent).toContain("Where does the scroll anchor live?");
  // Assistant markdown renders after mount.
  await expect.poll(() => container?.textContent ?? "").toContain("In the stream viewport.");
});
