// @vitest-environment jsdom

import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import type { HistoryStartPaginationState } from "./history-start-pagination";
import { HistoryStartSlot } from "./history-start-slot";

const DORMANT_VISIBLE: HistoryStartPaginationState = { status: "dormant", visible: true };
const FAILED_VISIBLE: HistoryStartPaginationState = { status: "failed", visible: true };
const LOADING_VISIBLE: HistoryStartPaginationState = { status: "loading", visible: true };
const noop = () => {};

describe("HistoryStartSlot", () => {
  afterEach(async () => {
    cleanup();
    await i18n.changeLanguage("en");
  });

  it("renders Load earlier when older history exists and calls onLoadEarlier when ready", () => {
    const onLoadEarlier = vi.fn();
    const { getByRole } = render(
      <HistoryStartSlot
        paginationState={DORMANT_VISIBLE}
        hasOlderHistory
        canLoadEarlier
        onLoadEarlier={onLoadEarlier}
      />,
    );

    const button = getByRole("button", { name: "Load earlier" });
    fireEvent.click(button);
    expect(onLoadEarlier).toHaveBeenCalledOnce();
  });

  it("disables Load earlier and Retry during the painted window before authoritative sync", () => {
    const onLoadEarlier = vi.fn();
    const { getByRole, rerender } = render(
      <HistoryStartSlot
        paginationState={DORMANT_VISIBLE}
        hasOlderHistory
        canLoadEarlier={false}
        onLoadEarlier={onLoadEarlier}
      />,
    );

    const loadButton = getByRole("button", { name: "Load earlier" });
    expect(loadButton.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(loadButton);
    expect(onLoadEarlier).not.toHaveBeenCalled();

    rerender(
      <HistoryStartSlot
        paginationState={FAILED_VISIBLE}
        hasOlderHistory
        canLoadEarlier={false}
        onLoadEarlier={onLoadEarlier}
      />,
    );
    const retryButton = getByRole("button", { name: "Retry" });
    expect(retryButton.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(retryButton);
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("renders Retry when older history loading failed and invokes the same manual load callback", () => {
    const onLoadEarlier = vi.fn();
    const { getByRole } = render(
      <HistoryStartSlot
        paginationState={FAILED_VISIBLE}
        hasOlderHistory
        canLoadEarlier
        onLoadEarlier={onLoadEarlier}
      />,
    );

    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(onLoadEarlier).toHaveBeenCalledOnce();
  });

  it("renders the spinner while loading and stays empty when no older history exists", () => {
    const { getByTestId, queryByRole, rerender } = render(
      <HistoryStartSlot
        paginationState={LOADING_VISIBLE}
        hasOlderHistory
        canLoadEarlier
        onLoadEarlier={noop}
      />,
    );
    expect(getByTestId("load-older-history-spinner")).toBeTruthy();
    expect(queryByRole("button")).toBeNull();

    rerender(
      <HistoryStartSlot
        paginationState={DORMANT_VISIBLE}
        hasOlderHistory={false}
        canLoadEarlier
        onLoadEarlier={noop}
      />,
    );
    expect(queryByRole("button")).toBeNull();
    expect(getByTestId("older-history-slot")).toBeTruthy();
  });
});
