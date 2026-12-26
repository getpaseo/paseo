import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { ContextWindowDetails } from "./context-window-details";

interface DetailsContext {
  percentage: number | null;
  usedTokens: number;
  maxTokens: number | null;
}

const CONTEXT: DetailsContext = { percentage: 40, usedTokens: 80_000, maxTokens: 200_000 };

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

function renderDetails(sessionMetrics: AgentMetric[], context: DetailsContext = CONTEXT): void {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ContextWindowDetails
          serverId="server"
          agentId="agent"
          context={context}
          sessionCost="$1.20"
          sessionMetrics={sessionMetrics}
          showTitle
          refreshable={false}
        />
      </QueryClientProvider>,
    ),
  );
}

it("shows what the provider reports about the session", async () => {
  renderDetails([
    { label: "Model", value: "opus" },
    { label: "Requests", value: "12" },
  ]);

  await expect.element(page.getByText("Model")).toBeVisible();
  await expect.element(page.getByText("opus")).toBeVisible();
  await expect.element(page.getByText("Requests")).toBeVisible();
  await expect.element(page.getByText("Session cost $1.20")).toBeVisible();
});

it("leaves the cost to the provider when it reports one", async () => {
  renderDetails([{ label: "Cost", value: "$1.25" }]);

  await expect.element(page.getByText("$1.25")).toBeVisible();
  expect(page.getByText("Session cost $1.20").elements()).toHaveLength(0);
});

it("shows the used tokens when the window size is unknown", async () => {
  renderDetails([], { percentage: null, usedTokens: 20_300, maxTokens: null });

  await expect.element(page.getByText("20k tokens used")).toBeVisible();
  expect(page.getByText("No context data").elements()).toHaveLength(0);
  expect(page.getByText(/% used/).elements()).toHaveLength(0);
});
