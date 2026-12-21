import type { FindShortcutPlatform } from "@/pane-find";

export interface FindInPageOptions {
  forward?: boolean;
  findNext?: boolean;
  matchCase?: boolean;
}

export interface FoundInPageResult {
  requestId: number;
  activeMatchOrdinal: number;
  matches: number;
  finalUpdate: boolean;
}

export interface FindInPageWebview {
  findInPage?: (text: string, options?: FindInPageOptions) => number;
  stopFindInPage?: (action: "clearSelection" | "keepSelection" | "activateSelection") => void;
}

export interface BrowserFindState {
  open: boolean;
  query: string;
  activeMatchOrdinal: number;
  matches: number;
  hasResult: boolean;
}

const INITIAL_STATE: BrowserFindState = {
  open: false,
  query: "",
  activeMatchOrdinal: 0,
  matches: 0,
  hasResult: false,
};

export function isBrowserFindStepShortcut(
  event: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "shiftKey" | "altKey">,
  platform: FindShortcutPlatform,
): "next" | "previous" | null {
  const primaryModifier = platform.isMac
    ? event.metaKey && !event.ctrlKey
    : event.ctrlKey && !event.metaKey;
  if (!primaryModifier || event.altKey || event.key.toLowerCase() !== "g") {
    return null;
  }
  return event.shiftKey ? "previous" : "next";
}

export class BrowserFindInPageController {
  private state: BrowserFindState = INITIAL_STATE;
  private activeRequestId: number | null = null;
  private readonly listeners = new Set<() => void>();

  public constructor(private readonly getWebview: () => FindInPageWebview | null) {}

  public readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  public readonly getSnapshot = (): BrowserFindState => this.state;

  public open(): void {
    const wasOpen = this.state.open;
    if (!wasOpen) {
      this.setState({ ...this.state, open: true });
    }
    if (this.state.query.length > 0 && (!wasOpen || this.activeRequestId === null)) {
      this.startSearch(this.state.query, { forward: true, findNext: true });
    }
  }

  public setQuery(nextQuery: string): void {
    if (nextQuery.length === 0) {
      this.activeRequestId = null;
      this.stopWebviewFind();
      this.setState({
        ...this.state,
        query: "",
        activeMatchOrdinal: 0,
        matches: 0,
        hasResult: false,
      });
      return;
    }

    this.setState({
      ...this.state,
      query: nextQuery,
    });
    this.startSearch(nextQuery, { forward: true, findNext: true });
  }

  public findNext(): void {
    this.step(true);
  }

  public findPrevious(): void {
    this.step(false);
  }

  public handleFoundInPage(result: FoundInPageResult): void {
    if (
      !this.state.open ||
      this.activeRequestId === null ||
      result.requestId !== this.activeRequestId
    ) {
      return;
    }
    this.setState({
      ...this.state,
      activeMatchOrdinal: result.activeMatchOrdinal,
      matches: result.matches,
      hasResult: true,
    });
  }

  public handleNavigate(): void {
    if (this.activeRequestId === null && !this.state.hasResult) {
      return;
    }
    this.activeRequestId = null;
    this.setState({
      ...this.state,
      activeMatchOrdinal: 0,
      matches: 0,
      hasResult: false,
    });
  }

  public close(): void {
    const hadSession = this.activeRequestId !== null || this.state.open;
    this.activeRequestId = null;
    if (hadSession) {
      this.stopWebviewFind();
    }
    if (!this.state.open && !this.state.hasResult) {
      return;
    }
    this.setState({
      ...this.state,
      open: false,
      activeMatchOrdinal: 0,
      matches: 0,
      hasResult: false,
    });
  }

  private step(forward: boolean): void {
    if (this.state.query.length === 0) {
      return;
    }
    const startFresh = !this.state.open || this.activeRequestId === null;
    if (!this.state.open) {
      this.setState({ ...this.state, open: true });
    }
    this.startSearch(this.state.query, { forward, findNext: startFresh });
  }

  private startSearch(query: string, options: FindInPageOptions): void {
    const webview = this.getWebview();
    if (typeof webview?.findInPage !== "function") {
      return;
    }
    try {
      this.activeRequestId = webview.findInPage(query, options);
    } catch {
      this.activeRequestId = null;
    }
  }

  private stopWebviewFind(): void {
    const webview = this.getWebview();
    if (typeof webview?.stopFindInPage !== "function") {
      return;
    }
    try {
      webview.stopFindInPage("clearSelection");
    } catch {
      // webview not yet attached or already destroyed
    }
  }

  private setState(next: BrowserFindState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener();
    }
  }
}
