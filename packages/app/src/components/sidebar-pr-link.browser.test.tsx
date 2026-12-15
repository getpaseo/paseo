import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { within } from "@testing-library/dom";
import { beforeEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { PrHint } from "@/git/pr-hint";
import { PullRequestItem } from "@/components/sidebar/workspace-meta-row";
import { PrBadge } from "./sidebar-workspace-list";

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

const DRAFT: PrHint = {
  url: "https://github.com/acme/app/pull/10906",
  number: 10906,
  state: "draft",
  forge: "github",
};

async function render(node: React.ReactNode) {
  await i18n.changeLanguage("en");
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  act(() => root.render(node));
  return within(container);
}

it("names the draft state on the hover-card link", async () => {
  const view = await render(<PrBadge hint={DRAFT} />);
  const link = view.getByRole("link", { name: "Pull request #10906, Draft" });
  expect(link.textContent).toBe("10906 Draft");
});

it("names the draft state on the sidebar link", async () => {
  const view = await render(<PullRequestItem hint={DRAFT} />);
  view.getByRole("link", { name: "Pull request #10906, Draft" });
});
