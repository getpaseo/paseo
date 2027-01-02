import type { FileFindOverlayState, FindPlacement } from "./overlay";

export type { FindPlacement };

/** Command surface of the native code editor's search session. */
export interface NativeFindTarget {
  search(query: string, step: "current" | "next" | "previous"): void;
  replace(replacement: string, all: boolean): void;
  clearSearch(): void;
  focus(): void;
  setFindWidgetSize(width: number, height: number): void;
}

/** Result emitted by the native code editor when matches or obstruction change. */
export interface GpuiSearchResult {
  query: string;
  /** 0-based active match index, or `-1` when no match is active. */
  index: number;
  count: number;
  matchCoversTopRight: boolean;
}

/**
 * Coordinates the shared `FileFindOverlay` with the native GPUI code editor.
 * The native view owns matching, selection, replacement, and top-right obstruction
 * measurement; this model tracks widget visibility, stale-result filtering, and
 * 0-based to 1-based display indices.
 */
export class GpuiFileFindModel {
  private target: NativeFindTarget | null = null;
  private readonly listeners = new Set<() => void>();
  private snapshot: FileFindOverlayState = {
    open: false,
    placement: "top",
    query: "",
    replacement: "",
    current: 0,
    total: 0,
    limited: false,
    readOnly: false,
  };

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): FileFindOverlayState => this.snapshot;

  readonly attach = (target: NativeFindTarget | null): void => {
    this.target = target;
  };

  readonly open = (): void => {
    const wasOpen = this.snapshot.open;
    if (!wasOpen) {
      this.snapshot = { ...this.snapshot, open: true };
      this.publish();
    }
    if (!wasOpen && this.snapshot.query) {
      this.target?.search(this.snapshot.query, "current");
    }
  };

  readonly close = (): void => {
    if (!this.snapshot.open) return;
    this.snapshot = {
      ...this.snapshot,
      open: false,
      placement: "top",
      current: 0,
      total: 0,
    };
    this.publish();
    this.target?.clearSearch();
    this.target?.focus();
  };

  readonly setSearch = (query: string): void => {
    if (!query) {
      this.snapshot = {
        ...this.snapshot,
        query: "",
        current: 0,
        total: 0,
        placement: "top",
      };
      this.publish();
      this.target?.clearSearch();
      return;
    }
    this.snapshot = { ...this.snapshot, query };
    this.publish();
    this.target?.search(query, "current");
  };

  readonly next = (): void => {
    if (!this.snapshot.query) return;
    this.target?.search(this.snapshot.query, "next");
  };

  readonly previous = (): void => {
    if (!this.snapshot.query) return;
    this.target?.search(this.snapshot.query, "previous");
  };

  readonly setReplacement = (replacement: string): void => {
    this.snapshot = { ...this.snapshot, replacement };
    this.publish();
  };

  readonly replace = (): void => {
    if (!this.snapshot.query) return;
    this.target?.replace(this.snapshot.replacement, false);
  };

  readonly replaceAll = (): void => {
    if (!this.snapshot.query) return;
    this.target?.replace(this.snapshot.replacement, true);
  };

  readonly setWidgetSize = (width: number, height: number): void => {
    this.target?.setFindWidgetSize(width, height);
  };

  readonly receiveResult = (result: GpuiSearchResult): void => {
    // Results for an earlier query or closed bar can arrive across the async bridge.
    if (!this.snapshot.open || result.query !== this.snapshot.query) return;
    const current = result.count > 0 && result.index >= 0 ? result.index + 1 : 0;
    const placement: FindPlacement = result.matchCoversTopRight ? "bottom" : "top";
    if (
      this.snapshot.current === current &&
      this.snapshot.total === result.count &&
      this.snapshot.placement === placement
    ) {
      return;
    }
    this.snapshot = {
      ...this.snapshot,
      current,
      total: result.count,
      placement,
    };
    this.publish();
  };

  private publish(): void {
    for (const listener of this.listeners) listener();
  }
}
