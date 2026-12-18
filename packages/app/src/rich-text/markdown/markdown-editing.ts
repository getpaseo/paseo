import type { MarkdownCodec, ParsedMarkdown } from "./codec";
import { checkMarkdownEligibility, MAX_EDITABLE_MARKDOWN_LENGTH } from "./eligibility";
import { inLineEndingsOf, toLineFeeds } from "./line-endings";
import { reconcileMarkdown } from "./reconcile";
import type { MarkdownEditorProps, MarkdownLineSeparator, MarkdownReadOnlyReason } from "./types";

// What one Markdown editor shows and what it has told its caller. It checks every value that
// arrives from outside, hands the engine view the text to show, and turns the view's edits into
// the caller's text. It never checks its own output, so typing cannot make a file read-only.

export type MarkdownEditingState =
  /** No value has arrived yet. */
  | { kind: "checking" }
  | { kind: "read-only"; reason: MarkdownReadOnlyReason }
  /** The view shows `source`; a new `revision` replaces what it shows. */
  | { kind: "editable"; source: string; revision: number };

export type MarkdownEditingProps = Pick<
  MarkdownEditorProps,
  "value" | "lineSeparator" | "onChange" | "onReadOnlyChange"
>;

const CHECKING: MarkdownEditingState = { kind: "checking" };

/**
 * Earlier edits kept for undo, beyond the opened text, which is always kept: as many as undo can
 * reach, and fewer for a large file.
 */
const HELD_EDITS = 100;
const HELD_TEXT_BUDGET = 4 * MAX_EDITABLE_MARKDOWN_LENGTH;

/** Text the caller holds, in its own line endings, and the blocks it attributes. */
interface CallerText {
  text: string;
  baseline: ParsedMarkdown;
}

/** A user edit to write: the view's blocks, and what the caller held before it. */
interface EditWrite {
  blocks: readonly string[];
  baseline: ParsedMarkdown;
  previous: string;
  lineSeparator: MarkdownLineSeparator;
}

export class MarkdownEditing {
  private readonly codec: MarkdownCodec;
  private props: MarkdownEditingProps | null = null;
  private state: MarkdownEditingState = CHECKING;
  private readonly listeners = new Set<() => void>();
  /** The text the caller holds, as far as this editor knows: its last value or its last edit. */
  private text: string | null = null;
  /** What the view shows, block by block. Null while nothing editable is shown. */
  private baseline: ParsedMarkdown | null = null;
  /** The view reported the same blocks as `baseline`, so edits can be written. */
  private verified = false;
  /**
   * Each text the caller held since the view showed its value, least recently used first: the
   * value as the view first showed it, then each edit. An Undo or Redo that comes back to one's
   * blocks writes its text again, so the caller holds its bytes again. The canonical blocks alone
   * would lose the spelling and the separators the reconcile could not see.
   */
  private held: CallerText[] = [];
  private revision = 0;
  /** What the caller was last told through `onReadOnlyChange`; undefined before the first call. */
  private reportedReason: MarkdownReadOnlyReason | null | undefined = undefined;

  constructor(codec: MarkdownCodec) {
    this.codec = codec;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): MarkdownEditingState => this.state;

  /** Takes the caller's latest props. A value the editor did not write is checked and shown. */
  update(props: MarkdownEditingProps): void {
    this.props = props;
    if (props.value === this.text) return;
    this.text = props.value;
    this.show(props.value);
  }

  /** The view shows the current revision with these blocks: the third part of the proof. */
  readonly load = (blocks: readonly string[]): void => {
    if (!this.baseline || this.verified) return;
    if (!holdsBlocks(this.baseline, blocks)) {
      this.becomeReadOnly("unstable");
      return;
    }
    this.verified = true;
    if (this.text !== null) this.held = [{ baseline: this.baseline, text: this.text }];
    this.report(null);
  };

  /**
   * A user edit in the view, written against the text the caller holds. The caller receives the
   * new text before this returns.
   */
  readonly edit = (blocks: readonly string[]): void => {
    this.apply(blocks, (write) => this.reconcile(write));
  };

  /**
   * An Undo or Redo in the view. Blocks the caller held before write that text again; others are
   * written as an edit.
   */
  readonly restore = (blocks: readonly string[]): void => {
    this.apply(blocks, (write) => this.takeHeld(blocks) ?? this.reconcile(write));
  };

  private apply(blocks: readonly string[], writeOf: (write: EditWrite) => CallerText): void {
    const { props, baseline, text: previous } = this;
    if (!props || !baseline || !this.verified || previous === null) return;
    const write = writeOf({ blocks, baseline, previous, lineSeparator: props.lineSeparator });
    this.baseline = write.baseline;
    if (write.text === previous) return;
    this.text = write.text;
    props.onChange(write.text);
  }

  /** The caller's text for the view's blocks, in the caller's line endings, held when it is new. */
  private reconcile({ blocks, baseline, previous, lineSeparator }: EditWrite): CallerText {
    const write = reconcileMarkdown({ codec: this.codec, baseline, blocks });
    const text = {
      baseline: write.baseline,
      text: inLineEndingsOf({ previous, text: write.text, lineSeparator }),
    };
    if (text.text !== previous) this.hold(text);
    return text;
  }

  /** The latest text held for `blocks`, now the most recently used, or null. */
  private takeHeld(blocks: readonly string[]): CallerText | null {
    const index = this.held.findLastIndex((text) => holdsBlocks(text.baseline, blocks));
    if (index < 0) return null;
    const text = this.held[index];
    // The opened text is always kept, so it stays first.
    if (index > 0) {
      this.held.splice(index, 1);
      this.held.push(text);
    }
    return text;
  }

  /** Keeps `text` for undo, letting go of the least recently used edits beyond the limits. */
  private hold(text: CallerText): void {
    this.held.push(text);
    while (this.held.length > 1 && exceedsHoldLimits(this.held.slice(1))) {
      this.held.splice(1, 1);
    }
  }

  private show(value: string): void {
    const eligibility = checkMarkdownEligibility({ body: value, codec: this.codec });
    if (eligibility.kind === "read-only") {
      this.becomeReadOnly(eligibility.reason);
      return;
    }
    this.baseline = eligibility.parsed;
    this.verified = false;
    this.held = [];
    this.revision += 1;
    this.setState({ kind: "editable", source: toLineFeeds(value), revision: this.revision });
  }

  private becomeReadOnly(reason: MarkdownReadOnlyReason): void {
    this.baseline = null;
    this.verified = false;
    this.held = [];
    this.setState({ kind: "read-only", reason });
    this.report(reason);
  }

  private report(reason: MarkdownReadOnlyReason | null): void {
    if (reason === this.reportedReason) return;
    this.reportedReason = reason;
    this.props?.onReadOnlyChange(reason);
  }

  private setState(state: MarkdownEditingState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }
}

function exceedsHoldLimits(edits: readonly CallerText[]): boolean {
  if (edits.length > HELD_EDITS) return true;
  return edits.reduce((size, edit) => size + edit.text.length, 0) > HELD_TEXT_BUDGET;
}

function holdsBlocks(parsed: ParsedMarkdown, blocks: readonly string[]): boolean {
  return (
    parsed.blocks.length === blocks.length &&
    parsed.blocks.every((block, index) => block.canonical === blocks[index])
  );
}
