import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { UsageCard } from "./card";
import type { UsageDisplay } from "./display";
import type { UsageReportEntry } from "./types";

const NOOP = () => {};

const DISPLAY: UsageDisplay = {
  displayAs: "used",
  setDisplayAs: NOOP,
  isPinned: () => false,
  togglePin: NOOP,
  arrange: (reports) => [...reports],
  arrangeCards: NOOP,
  isCardOn: () => true,
  setCardOn: NOOP,
};

function makeEntry(account: UsageReportEntry["account"]): UsageReportEntry {
  return {
    id: "antigravity:default",
    sourceId: "antigravity",
    sourceLabel: "Antigravity",
    account,
    fetchedAt: "2026-12-01T00:00:00.000Z",
    successfulAt: "2026-12-01T00:00:00.000Z",
    report: {
      status: "available",
      windows: [{ id: "session", label: "Session", usedPct: 25 }],
    },
  };
}

let root: Root;
let container: HTMLDivElement;
let queryClient: QueryClient;

beforeEach(async () => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  await i18n.changeLanguage("en");
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  queryClient.clear();
  container.remove();
  await i18n.changeLanguage("en");
  vi.unstubAllGlobals();
});

function renderCard(entry: UsageReportEntry, { refreshable }: { refreshable: boolean }) {
  act(() =>
    root.render(
      <QueryClientProvider client={queryClient}>
        <UsageCard
          serverId="srv-test"
          entry={entry}
          display={DISPLAY}
          pinnable={false}
          refreshable={refreshable}
        />
      </QueryClientProvider>,
    ),
  );
}

function findCard(rootElement: HTMLElement): HTMLElement {
  const card = rootElement.querySelector('[data-testid="usage-report-antigravity:default"]');
  if (!(card instanceof HTMLElement)) {
    throw new Error("Expected usage card element to be mounted");
  }
  return card;
}

function findFooterRow(rootElement: HTMLElement): {
  freshness: HTMLElement;
  footerRow: HTMLElement;
} {
  const freshness = rootElement.querySelector('[data-testid="usage-freshness"]');
  if (!(freshness instanceof HTMLElement)) {
    throw new Error("Expected usage-freshness element to be mounted");
  }
  const footerRow = freshness.parentElement;
  if (!(footerRow instanceof HTMLElement)) {
    throw new Error("Expected usage-freshness to have a footer row parent");
  }
  return { freshness, footerRow };
}

describe("UsageCard footer", () => {
  it.each([
    ["absent", {}],
    ["empty", { label: "" }],
  ] as const)(
    "mounts a View spacer instead of an empty Text node when account label is %s and freshness is inline",
    (_caseName, account) => {
      renderCard(makeEntry(account), { refreshable: false });

      const { freshness, footerRow } = findFooterRow(container);
      expect(footerRow.children).toHaveLength(2);
      expect(footerRow.children[0]?.getAttribute("dir")).toBeNull();
      expect(footerRow.children[1]).toBe(freshness);

      // In react-native-web, Text renders with dir="auto"; only the freshness Text should mount.
      const footerTextNodes = Array.from(footerRow.querySelectorAll('[dir="auto"]'));
      expect(footerTextNodes).toEqual([freshness]);
    },
  );

  it("renders the account label Text alongside inline freshness when label is present", () => {
    renderCard(makeEntry({ label: "ada@example.com" }), { refreshable: false });

    const { freshness, footerRow } = findFooterRow(container);
    const footerTextNodes = Array.from(footerRow.querySelectorAll('[dir="auto"]'));
    expect(footerTextNodes).toHaveLength(2);
    expect(footerTextNodes[0]?.textContent).toBe("ada@example.com");
    expect(footerTextNodes[1]).toBe(freshness);
  });

  it("renders the account label without freshness when freshness is not inline", () => {
    renderCard(makeEntry({ label: "ada@example.com" }), { refreshable: true });

    expect(container.querySelector('[data-testid="usage-freshness"]')).toBeNull();
    const card = findCard(container);
    // Header, bars, and footer row.
    expect(card.children).toHaveLength(3);
    const footerRow = card.children[2];
    expect(footerRow?.textContent).toBe("ada@example.com");
  });

  it("omits the footer row when both account label and inline freshness are absent", () => {
    renderCard(makeEntry({}), { refreshable: true });

    expect(container.querySelector('[data-testid="usage-freshness"]')).toBeNull();
    const card = findCard(container);
    // Only header and bars mount when neither footer label nor inline freshness is shown.
    expect(card.children).toHaveLength(2);
  });
});
