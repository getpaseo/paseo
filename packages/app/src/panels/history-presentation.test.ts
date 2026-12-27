import { describe, expect, it } from "vitest";
import { resolveHistoryPresentation } from "./history-presentation";

function resolve(overrides: Partial<Parameters<typeof resolveHistoryPresentation>[0]> = {}) {
  return resolveHistoryPresentation({
    isNative: true,
    hasSynchronousInitialPlacement: false,
    isInitialHistoryLoading: false,
    hasDraft: false,
    showHistorySyncError: false,
    isHistoryUnavailable: false,
    showHistorySyncOverlay: false,
    isSwitchCovering: false,
    awaitsHostHistory: false,
    isRevealed: false,
    ...overrides,
  });
}

describe("resolveHistoryPresentation", () => {
  describe("with synchronous Frame 1 native end-pinning (GPUI)", () => {
    it("renders cached history visible on Commit 1 without initial-fill overlay or LegendList hide", () => {
      const presentation = resolve({
        isNative: true,
        hasSynchronousInitialPlacement: true,
        isInitialHistoryLoading: false,
        isRevealed: false,
      });

      expect(presentation).toEqual({
        isInitialHistoryHidden: false,
        isHistoryShown: true,
        suppressInitialHide: true,
        showInitialHistoryOverlay: false,
        showsSyncStatus: true,
      });
    });

    it("keeps the loading overlay active when an uncached workspace is fetching initial history", () => {
      const presentation = resolve({
        isNative: true,
        hasSynchronousInitialPlacement: true,
        isInitialHistoryLoading: true,
        awaitsHostHistory: true,
        isRevealed: false,
      });

      expect(presentation).toEqual({
        isInitialHistoryHidden: true,
        isHistoryShown: false,
        suppressInitialHide: false,
        showInitialHistoryOverlay: true,
        showsSyncStatus: false,
      });
    });

    it("does not suppress initial hide while the history sync overlay is covering the pane", () => {
      const presentation = resolve({
        isNative: true,
        hasSynchronousInitialPlacement: true,
        isInitialHistoryLoading: false,
        showHistorySyncOverlay: true,
        isRevealed: false,
      });

      expect(presentation.suppressInitialHide).toBe(false);
      expect(presentation.isHistoryShown).toBe(false);
      expect(presentation.showsSyncStatus).toBe(false);
    });
  });

  describe("on non-GPUI native (Android and iOS)", () => {
    it("waits for placement and shows initial-fill overlay on Commit 1 when uncovered", () => {
      const presentation = resolve({
        isNative: true,
        hasSynchronousInitialPlacement: false,
        isInitialHistoryLoading: false,
        isSwitchCovering: false,
        isRevealed: false,
      });

      expect(presentation).toEqual({
        isInitialHistoryHidden: true,
        isHistoryShown: false,
        suppressInitialHide: false,
        showInitialHistoryOverlay: true,
        showsSyncStatus: false,
      });
    });

    it("reveals once the list reports placement", () => {
      const presentation = resolve({
        isNative: true,
        hasSynchronousInitialPlacement: false,
        isInitialHistoryLoading: false,
        isRevealed: true,
      });

      expect(presentation).toEqual({
        isInitialHistoryHidden: false,
        isHistoryShown: true,
        suppressInitialHide: false,
        showInitialHistoryOverlay: false,
        showsSyncStatus: true,
      });
    });

    it("suppresses LegendList hide and skips duplicate local overlay when the switch cover is up", () => {
      const presentation = resolve({
        isNative: true,
        hasSynchronousInitialPlacement: false,
        isInitialHistoryLoading: false,
        isSwitchCovering: true,
        awaitsHostHistory: false,
        isRevealed: false,
      });

      expect(presentation).toEqual({
        isInitialHistoryHidden: true,
        isHistoryShown: false,
        suppressInitialHide: true,
        showInitialHistoryOverlay: false,
        showsSyncStatus: false,
      });
    });

    it("does not wait for placement when there is no history to place", () => {
      expect(resolve({ hasDraft: true }).showInitialHistoryOverlay).toBe(false);
      expect(resolve({ showHistorySyncError: true }).showInitialHistoryOverlay).toBe(false);
      expect(resolve({ isHistoryUnavailable: true }).showInitialHistoryOverlay).toBe(false);
      expect(resolve({ isHistoryUnavailable: true }).showsSyncStatus).toBe(false);
      expect(resolve({ isHistoryUnavailable: true, isRevealed: true }).isHistoryShown).toBe(false);
    });
  });

  describe("on web", () => {
    it("shows the initial overlay only while initial history is loading", () => {
      expect(
        resolve({
          isNative: false,
          hasSynchronousInitialPlacement: false,
          isInitialHistoryLoading: false,
        }),
      ).toEqual({
        isInitialHistoryHidden: false,
        isHistoryShown: true,
        suppressInitialHide: false,
        showInitialHistoryOverlay: false,
        showsSyncStatus: true,
      });

      expect(
        resolve({
          isNative: false,
          hasSynchronousInitialPlacement: false,
          isInitialHistoryLoading: true,
        }),
      ).toEqual({
        isInitialHistoryHidden: true,
        isHistoryShown: false,
        suppressInitialHide: false,
        showInitialHistoryOverlay: true,
        showsSyncStatus: false,
      });
    });
  });
});
