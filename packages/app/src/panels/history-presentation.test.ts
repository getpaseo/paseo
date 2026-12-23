import { describe, expect, it } from "vitest";
import { resolveHistoryPresentation } from "./history-presentation";

function resolve(overrides: Partial<Parameters<typeof resolveHistoryPresentation>[0]> = {}) {
  return resolveHistoryPresentation({
    placement: { canPaintCachedRows: false, waitsForPlacement: true },
    isInitialHistoryLoading: false,
    hasDraft: false,
    showHistorySyncError: false,
    isHistoryUnavailable: false,
    showHistorySyncOverlay: false,
    isRevealed: false,
    ...overrides,
  });
}

describe("resolveHistoryPresentation", () => {
  describe("with synchronous Frame 1 native end-pinning (GPUI)", () => {
    it("renders cached history visible on Commit 1 without initial-fill overlay or LegendList hide", () => {
      const presentation = resolve({
        placement: { canPaintCachedRows: true, waitsForPlacement: false },
        isInitialHistoryLoading: false,
        isRevealed: false,
      });

      expect(presentation).toEqual({
        isAwaitingPlacement: false,
        isHistoryShown: true,
        showInitialHistoryOverlay: false,
      });
    });

    it("keeps the loading overlay active when an uncached workspace is fetching initial history", () => {
      const presentation = resolve({
        placement: { canPaintCachedRows: true, waitsForPlacement: false },
        isInitialHistoryLoading: true,
        isRevealed: false,
      });

      expect(presentation).toEqual({
        isAwaitingPlacement: true,
        isHistoryShown: false,
        showInitialHistoryOverlay: true,
      });
    });

    it("keeps history covered while the history sync overlay is covering the pane", () => {
      const presentation = resolve({
        placement: { canPaintCachedRows: true, waitsForPlacement: false },
        isInitialHistoryLoading: false,
        showHistorySyncOverlay: true,
        isRevealed: false,
      });

      expect(presentation.isHistoryShown).toBe(false);
    });
  });

  describe("on native", () => {
    it("waits for placement and shows initial-fill overlay on Commit 1 on iOS", () => {
      const presentation = resolve({
        isInitialHistoryLoading: false,
        isRevealed: false,
      });

      expect(presentation).toEqual({
        isAwaitingPlacement: true,
        isHistoryShown: false,
        showInitialHistoryOverlay: true,
      });
    });

    it("reveals once the list reports placement", () => {
      const presentation = resolve({
        isInitialHistoryLoading: false,
        isRevealed: true,
      });

      expect(presentation).toEqual({
        isAwaitingPlacement: false,
        isHistoryShown: true,
        showInitialHistoryOverlay: false,
      });
    });

    it("draws cached Android history immediately while placement still gates deferred work", () => {
      expect(resolve({ placement: { canPaintCachedRows: true, waitsForPlacement: true } })).toEqual(
        {
          isAwaitingPlacement: true,
          isHistoryShown: true,
          showInitialHistoryOverlay: false,
        },
      );
      expect(
        resolve({
          placement: { canPaintCachedRows: true, waitsForPlacement: true },
          isInitialHistoryLoading: true,
        }).showInitialHistoryOverlay,
      ).toBe(true);
    });

    it("does not wait for placement when there is no history to place", () => {
      expect(resolve({ hasDraft: true }).showInitialHistoryOverlay).toBe(false);
      expect(resolve({ showHistorySyncError: true }).showInitialHistoryOverlay).toBe(false);
      expect(resolve({ isHistoryUnavailable: true }).showInitialHistoryOverlay).toBe(false);
      expect(resolve({ isHistoryUnavailable: true, isRevealed: true }).isHistoryShown).toBe(false);
    });
  });

  describe("on web", () => {
    it("shows the initial overlay only while initial history is loading", () => {
      expect(
        resolve({
          placement: { canPaintCachedRows: false, waitsForPlacement: false },
          isInitialHistoryLoading: false,
        }),
      ).toEqual({
        isAwaitingPlacement: false,
        isHistoryShown: true,
        showInitialHistoryOverlay: false,
      });

      expect(
        resolve({
          placement: { canPaintCachedRows: false, waitsForPlacement: false },
          isInitialHistoryLoading: true,
        }),
      ).toEqual({
        isAwaitingPlacement: true,
        isHistoryShown: false,
        showInitialHistoryOverlay: true,
      });
    });
  });
});
