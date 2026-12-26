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
        onRetry={noop}
      />,
    );

    const button = getByRole("button", { name: "Load earlier" });
    fireEvent.click(button);
    expect(onLoadEarlier).toHaveBeenCalledOnce();
  });

  it("disables Load earlier during the painted window before authoritative sync so there is no dead click", () => {
    const onLoadEarlier = vi.fn();
    const { getByRole } = render(
      <HistoryStartSlot
        paginationState={DORMANT_VISIBLE}
        hasOlderHistory
        canLoadEarlier={false}
        onLoadEarlier={onLoadEarlier}
        onRetry={noop}
      />,
    );

    const button = getByRole("button", { name: "Load earlier" });
    expect(button.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(button);
    expect(onLoadEarlier).not.toHaveBeenCalled();
  });

  it("renders Retry when older history loading failed and calls onRetry", () => {
    const onRetry = vi.fn();
    const { getByRole } = render(
      <HistoryStartSlot
        paginationState={FAILED_VISIBLE}
        hasOlderHistory
        canLoadEarlier
        onLoadEarlier={noop}
        onRetry={onRetry}
      />,
    );

    fireEvent.click(getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("renders the spinner while loading and stays empty when no older history exists", () => {
    const { getByTestId, queryByRole, rerender } = render(
      <HistoryStartSlot
        paginationState={LOADING_VISIBLE}
        hasOlderHistory
        canLoadEarlier
        onLoadEarlier={noop}
        onRetry={noop}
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
        onRetry={noop}
      />,
    );
    expect(queryByRole("button")).toBeNull();
    expect(getByTestId("older-history-slot")).toBeTruthy();
  });
});
