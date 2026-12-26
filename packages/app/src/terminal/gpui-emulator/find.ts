import type {
  TerminalFindHandle,
  TerminalFindResult,
} from "../../components/terminal-emulator-contract";
import type { SearchResult, TerminalAppShortcut } from "../../../../paseo-ghostty-terminal/src";
import { findShortcut } from "../../pane-find/find-shortcut";
import { getShortcutOs } from "../../utils/shortcut-platform";

/** Which match to move to; "current" stays on the one already picked. */
export type SearchStep = "current" | "next" | "previous";

/** The native terminals' search, by session id. */
export interface GhosttySearchNative {
  search(sessionId: string, query: string, step: SearchStep): void;
  clearSearch(sessionId: string): void;
  /** Returns how to stop listening. */
  onSearchResult(listener: (result: SearchResult) => void): () => void;
}

interface Size {
  width: number;
  height: number;
}

const NOTHING_FOUND: TerminalFindResult = {
  resultIndex: -1,
  resultCount: 0,
  limited: false,
  placement: "top",
};

/** Find's keystroke, which the view has to leave to the app. */
export function findAppShortcut(): TerminalAppShortcut {
  const { code, ctrl, meta, shift, alt } = findShortcut({ isMac: getShortcutOs() === "mac" });
  return { code, ctrl, meta, shift, alt };
}

/** The search of one native terminal, as the find bar drives it. */
export class GhosttySearch implements TerminalFindHandle {
  private query = "";
  private widget: Size | null = null;
  private view: Size | null = null;
  private stopResults: (() => void) | null = null;

  constructor(
    private readonly native: GhosttySearchNative,
    private readonly sessionId: string,
    private readonly report: (result: TerminalFindResult) => void,
  ) {}

  start(): void {
    this.stopResults = this.native.onSearchResult((result) => {
      // A result for an earlier query can arrive after the query has moved on.
      if (result.sessionId !== this.sessionId || result.query !== this.query) return;
      this.report({
        resultIndex: result.resultIndex,
        resultCount: result.resultCount,
        limited: false,
        placement: this.coversMatch(result) ? "bottom" : "top",
      });
    });
  }

  stop(): void {
    this.query = "";
    this.stopResults?.();
    this.stopResults = null;
  }

  /** The find bar's size. It sits in the view's top right corner. */
  setWidgetSize(size: Size): void {
    this.widget = size;
  }

  /** The size of the view that paints the terminal. */
  setViewSize(size: Size): void {
    this.view = size;
  }

  search(query: string, direction?: "next" | "previous"): void {
    if (!query) {
      this.clear();
      return;
    }
    this.query = query;
    this.native.search(this.sessionId, query, direction ?? "current");
  }

  clear(): void {
    this.query = "";
    this.native.clearSearch(this.sessionId);
    this.report(NOTHING_FOUND);
  }

  private coversMatch({ matchRow, matchEndColumn, columns, rows }: SearchResult): boolean {
    const { view, widget } = this;
    if (!view || !widget || matchRow < 0) return false;
    const top = matchRow * (view.height / rows);
    const right = matchEndColumn * (view.width / columns);
    return top < widget.height && right > view.width - widget.width;
  }
}
