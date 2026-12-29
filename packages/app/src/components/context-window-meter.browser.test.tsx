import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { i18n } from "@/i18n/i18next";
import { ContextWindowMeter } from "./context-window-meter";

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function renderMeter(promptCacheExpiresAt: number | null): void {
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ActionRegistryProvider actions={actions} scopes={scopes}>
          <ContextWindowMeter
            serverId="server"
            agentId="agent"
            maxTokens={200_000}
            usedTokens={80_000}
            promptCacheExpiresAt={promptCacheExpiresAt}
          />
        </ActionRegistryProvider>
      </QueryClientProvider>,
    ),
  );
}

it("counts the prompt cache down beside the ring", async () => {
  renderMeter(Date.now() + 52 * 60_000 + 30_000);

  await expect.element(page.getByTestId("prompt-cache-label")).toHaveTextContent("52m");
});

it("ticks through the last seconds and then reads expired", async () => {
  renderMeter(Date.now() + 2_500);

  await expect.element(page.getByTestId("prompt-cache-label")).toHaveTextContent(/^0:0[123]$/);
  await expect
    .element(page.getByTestId("prompt-cache-label"), { timeout: 6_000 })
    .toHaveTextContent("Expired");
});

it("shows the ring alone when the provider reports no prompt cache", async () => {
  renderMeter(null);

  await expect.element(page.getByTestId("context-window-meter")).toBeVisible();
  expect(page.getByTestId("prompt-cache-label").elements()).toHaveLength(0);
});
