import type { MarkdownCodec, ParsedMarkdown } from "./codec";
import { checkMarkdownEligibility } from "./eligibility";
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
   * The value as the view first showed it. Edits that come back to its blocks, as undo does,
   * write its text, so the caller holds its bytes again.
   */
  private opened: CallerText | null = null;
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
    if (!sameBlocks(canonicalsOf(this.baseline), blocks)) {
      this.becomeReadOnly("unstable");
      return;
    }
    this.verified = true;
    if (this.text !== null) this.opened = { baseline: this.baseline, text: this.text };
    this.report(null);
  };

  /** A user edit in the view. The caller receives the new text before this returns. */
  readonly edit = (blocks: readonly string[]): void => {
    const { props, baseline, text: previous } = this;
    if (!props || !baseline || !this.verified || previous === null) return;
    const write = this.write({ blocks, baseline, previous, lineSeparator: props.lineSeparator });
    this.baseline = write.baseline;
    if (write.text === previous) return;
    this.text = write.text;
    props.onChange(write.text);
  };

  /** The caller's text for the view's blocks, in the caller's line endings. */
  private write({ blocks, baseline, previous, lineSeparator }: EditWrite): CallerText {
    const opened = this.opened;
    if (opened && sameBlocks(canonicalsOf(opened.baseline), blocks)) return opened;
    const write = reconcileMarkdown({ codec: this.codec, baseline, blocks });
    return {
      baseline: write.baseline,
      text: inLineEndingsOf({ previous, text: write.text, lineSeparator }),
    };
  }

  private show(value: string): void {
    const eligibility = checkMarkdownEligibility({ body: value, codec: this.codec });
    if (eligibility.kind === "read-only") {
      this.becomeReadOnly(eligibility.reason);
      return;
    }
    this.baseline = eligibility.parsed;
    this.verified = false;
    this.opened = null;
    this.revision += 1;
    this.setState({ kind: "editable", source: toLineFeeds(value), revision: this.revision });
  }

  private becomeReadOnly(reason: MarkdownReadOnlyReason): void {
    this.baseline = null;
    this.verified = false;
    this.opened = null;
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

function canonicalsOf(parsed: ParsedMarkdown): string[] {
  return parsed.blocks.map((block) => block.canonical);
}

function sameBlocks(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((block, index) => block === b[index]);
}
