import type { ComposerKeyPressEvent } from "@/composer/input/input";

interface RecalledMessage {
  index: number;
  text: string;
}

export type RecallArrow = "ArrowUp" | "ArrowDown";
export type RecallArrowsKey = "none" | "up" | "down" | "both";

const NO_ARROWS: readonly RecallArrow[] = [];
const ARROW_UP_ONLY: readonly RecallArrow[] = ["ArrowUp"];
const ARROW_DOWN_ONLY: readonly RecallArrow[] = ["ArrowDown"];
const BOTH_ARROWS: readonly RecallArrow[] = ["ArrowUp", "ArrowDown"];

export function recallArrowsFromKey(key: RecallArrowsKey): readonly RecallArrow[] {
  switch (key) {
    case "up":
      return ARROW_UP_ONLY;
    case "down":
      return ARROW_DOWN_ONLY;
    case "both":
      return BOTH_ARROWS;
    default:
      return NO_ARROWS;
  }
}

/**
 * Walks the messages already sent to an agent from an empty composer, like a
 * shell's Up/Down history. A message stays recalled only while the composer
 * still holds its exact text; the first edit hands the arrows back to the caret.
 */
export class ComposerRecall {
  private recalled: RecalledMessage | null = null;

  /** True while the composer shows a recalled message the user has not edited. */
  isShowing(text: string): boolean {
    return this.recalled !== null && this.recalled.text === text;
  }

  /**
   * Compact mask of arrow keys that walk prompt history from `snapshot` instead of moving the
   * caret. Mirrors `handleKeyPress` so callers can reserve those keys synchronously.
   */
  reservedArrowsKey(snapshot: ComposerKeyPressEvent["input"]): RecallArrowsKey {
    const { text, selection } = snapshot;
    if (selection.start !== selection.end) return "none";
    if (!this.isShowing(text)) {
      return text.length === 0 ? "up" : "none";
    }
    const onFirstLine = isCaretOnFirstLine(text, selection.start);
    const onLastLine = isCaretOnLastLine(text, selection.start);
    if (onFirstLine && onLastLine) return "both";
    if (onFirstLine) return "up";
    if (onLastLine) return "down";
    return "none";
  }

  /** Arrow keys that walk prompt history from `snapshot` instead of moving the caret. */
  reservedArrows(snapshot: ComposerKeyPressEvent["input"]): readonly RecallArrow[] {
    return recallArrowsFromKey(this.reservedArrowsKey(snapshot));
  }

  /**
   * Returns the text the composer should show for this key press, or null to
   * leave the key to the input. `readSentMessages` is newest first and is only
   * read for keys recall acts on.
   */
  handleKeyPress(
    event: ComposerKeyPressEvent,
    readSentMessages: () => readonly string[],
  ): string | null {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return null;
    if (event.hasModifier) return null;
    const { text, selection } = event.input;
    if (selection.start !== selection.end) return null;

    const recalled = this.isShowing(text) ? this.recalled : null;
    if (!recalled) {
      this.recalled = null;
      if (event.key !== "ArrowUp" || text.length > 0) return null;
      return this.show(readSentMessages(), 0);
    }

    if (event.key === "ArrowUp") {
      if (!isCaretOnFirstLine(text, selection.start)) return null;
      return this.show(readSentMessages(), recalled.index + 1);
    }
    if (!isCaretOnLastLine(text, selection.start)) return null;
    if (recalled.index === 0) {
      this.recalled = null;
      return "";
    }
    return this.show(readSentMessages(), recalled.index - 1);
  }

  private show(messages: readonly string[], index: number): string | null {
    const text = messages[index];
    if (text === undefined) return null;
    this.recalled = { index, text };
    return text;
  }
}

function isCaretOnFirstLine(text: string, caret: number): boolean {
  return !text.slice(0, caret).includes("\n");
}

function isCaretOnLastLine(text: string, caret: number): boolean {
  return !text.slice(caret).includes("\n");
}
