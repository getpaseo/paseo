import { cleanup, render, screen } from "@testing-library/react";
import { useCallback, useRef, useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import type { BrowserHistoryEntry } from "@/desktop/host";
import {
  HistorySuggestionsList,
  useHistorySuggestionsDismissal,
  useHistorySuggestionsKeyboard,
} from "./pane/index.electron";

const WORK_ENTRIES: BrowserHistoryEntry[] = [
  {
    profileSlug: "work",
    url: "https://example.com/alpha",
    title: "Alpha docs",
    visitedAt: "2026-12-27T10:00:00.000Z",
  },
  {
    profileSlug: "work",
    url: "https://example.com/beta",
    title: "Beta docs",
    visitedAt: "2026-12-27T09:00:00.000Z",
  },
];

const DEFAULT_ENTRIES: BrowserHistoryEntry[] = [
  {
    profileSlug: "default",
    url: "https://example.com/default-only",
    title: "Default profile page",
    visitedAt: "2026-12-27T11:00:00.000Z",
  },
];

/**
 * Reproduces the pane's real wiring: the URL input's blur and the outside
 * pointerdown both go through the production dismissal hook, and the list
 * unmounts on close exactly like the pane. A click on a suggestion therefore
 * runs the real pointerdown -> mousedown/blur -> pointerup -> click sequence.
 */
function SuggestionsHarness({
  entries,
  onPick,
}: {
  entries: BrowserHistoryEntry[];
  onPick: (entry: BrowserHistoryEntry) => void;
}) {
  const [highlighted, setHighlighted] = useState(-1);
  const [visible, setVisible] = useState(true);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const getElement = useCallback(() => inputRef.current, []);
  const getWrapElement = useCallback(() => wrapRef.current, []);
  const handleHighlight = useCallback((index: number) => {
    setHighlighted(index);
  }, []);
  const handleClose = useCallback(() => {
    setVisible(false);
  }, []);
  useHistorySuggestionsKeyboard({
    getElement,
    suggestions: visible ? entries : [],
    highlighted,
    onHighlightChange: handleHighlight,
    onPick,
    onClose: handleClose,
  });
  const handleBlur = useHistorySuggestionsDismissal({
    getWrapElement,
    open: visible && entries.length > 0,
    onClose: handleClose,
  });
  return (
    <>
      <div ref={wrapRef}>
        <input data-testid="url-input" onBlur={handleBlur} ref={inputRef} />
        {visible && entries.length > 0 ? (
          <HistorySuggestionsList
            entries={entries}
            highlightedIndex={highlighted}
            onPick={onPick}
          />
        ) : null}
      </div>
      <button data-testid="outside-button" type="button">
        outside
      </button>
    </>
  );
}

afterEach(() => {
  cleanup();
});

describe("browser history suggestion UI", () => {
  it("renders the current profile's entries and swaps content with the profile fixture", () => {
    const { rerender } = render(<SuggestionsHarness entries={WORK_ENTRIES} onPick={vi.fn()} />);

    expect(screen.getByText("Alpha docs")).toBeTruthy();
    expect(screen.getByText("https://example.com/beta")).toBeTruthy();
    expect(screen.queryByText("Default profile page")).toBeNull();

    // Redered with the other profile's entries (as after a profile switch with
    // a fresh search), the previous profile's entries are gone entirely.
    rerender(<SuggestionsHarness entries={DEFAULT_ENTRIES} onPick={vi.fn()} />);

    expect(screen.getByText("Default profile page")).toBeTruthy();
    expect(screen.queryByText("Alpha docs")).toBeNull();
    expect(screen.queryByText("Beta docs")).toBeNull();
  });

  it("picks the clicked suggestion through the real pointerdown-blur-click sequence", async () => {
    const onPick = vi.fn<(entry: BrowserHistoryEntry) => void>();
    render(<SuggestionsHarness entries={WORK_ENTRIES} onPick={onPick} />);

    // Focus the URL input first so clicking the item really blurs it: without
    // the dismissal guard the list would unmount before the click lands.
    await userEvent.click(screen.getByTestId("url-input"));
    await userEvent.click(screen.getByTestId("browser-history-suggestion-1"));

    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(WORK_ENTRIES[1]);
  });

  it("closes the list on a true blur outside the URL bar", async () => {
    render(<SuggestionsHarness entries={WORK_ENTRIES} onPick={vi.fn()} />);

    await userEvent.click(screen.getByTestId("url-input"));
    expect(screen.getByTestId("browser-history-suggestions")).toBeTruthy();

    await userEvent.click(screen.getByTestId("outside-button"));

    expect(screen.queryByTestId("browser-history-suggestions")).toBeNull();
  });

  it("moves highlight with arrows and picks on Enter", async () => {
    const onPick = vi.fn<(entry: BrowserHistoryEntry) => void>();
    render(<SuggestionsHarness entries={WORK_ENTRIES} onPick={onPick} />);

    await userEvent.click(screen.getByTestId("url-input"));
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    await userEvent.keyboard("{Enter}");

    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(WORK_ENTRIES[1]);
  });

  it("does not pick on Enter without a highlight (direct typed navigation path)", async () => {
    const onPick = vi.fn<(entry: BrowserHistoryEntry) => void>();
    render(<SuggestionsHarness entries={WORK_ENTRIES} onPick={onPick} />);

    await userEvent.click(screen.getByTestId("url-input"));
    await userEvent.keyboard("{Enter}");

    expect(onPick).not.toHaveBeenCalled();
  });

  it("closes the list on Escape", async () => {
    const onPick = vi.fn<(entry: BrowserHistoryEntry) => void>();
    render(<SuggestionsHarness entries={WORK_ENTRIES} onPick={onPick} />);

    expect(screen.getByTestId("browser-history-suggestions")).toBeTruthy();
    await userEvent.click(screen.getByTestId("url-input"));
    await userEvent.keyboard("{Escape}");

    expect(screen.queryByTestId("browser-history-suggestions")).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
  });
});
