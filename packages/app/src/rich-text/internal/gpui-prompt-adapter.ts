import type { TextStyle, ViewStyle } from "react-native";
import type {
  PromptPastedLocalFile,
  PromptReservedKey as NativeReservedKey,
  PromptTokenSpec,
} from "../../../../paseo-rich-prompt/src";
import type { Theme } from "@/styles/theme";
import { hexColorWithAlpha } from "@/utils/color";
import { readPromptTokens, type PromptLanguage, type PromptPhase } from "./grammar";
import { normalizeLineBreaks, normalizeSelection } from "../prompt/text-change";
import type {
  PromptEditorHandle,
  PromptEditorProps,
  PromptKeyEvent,
  PromptReplaceOptions,
  PromptReservedKey,
  PromptSelection,
  PromptSnapshot,
} from "../prompt/types";

// Pure logic bridging `@/rich-text`'s `PromptEditor` / `PromptText` contracts to
// `@paseo/gpui-rich-prompt` without importing React Native host components, so unit tests can
// exercise tokenization, silent handle semantics, theme mapping, and paste delegation directly.

export interface GpuiPromptPillColors {
  filePillBackgroundColor: string;
  filePillTextColor: string;
  accentPillBackgroundColor: string;
  accentPillTextColor: string;
  pillOutlineColor: string;
}

export interface GpuiPromptTextThemeProps extends GpuiPromptPillColors {
  fontFamily: string;
  fontSize: number;
  textColor: string;
  selectionColor: string;
  matchHighlightColor: string;
  activeMatchHighlightColor: string;
  activeMatchOutlineColor: string;
  tooltipBackgroundColor: string;
  tooltipTextColor: string;
  tooltipBorderColor: string;
}

export interface GpuiPromptTextTypography {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  textColor: string;
}

export interface GpuiPromptEditorCommands {
  focus(): void;
  blur(): void;
  replaceText(
    text: string,
    tokens: readonly PromptTokenSpec[],
    selection: PromptSelection,
    undoable: boolean,
  ): void;
  setTokens(expectedText: string, tokens: readonly PromptTokenSpec[]): void;
  setSelection(start: number, end: number): void;
  reset(initialText?: string, tokens?: readonly PromptTokenSpec[]): void;
  applyPaste(pasteSeq: number, textToInsert: string): void;
}

export interface GpuiKeyPressEvent {
  readonly key: string;
  readonly shiftKey: boolean;
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly text: string;
  readonly selectionStart: number;
  readonly selectionEnd: number;
}

export interface GpuiPasteEvent {
  readonly pasteSeq: number;
  readonly text: string;
  readonly filesJson: string;
}

export const EMPTY_RESERVED_KEYS: readonly PromptReservedKey[] = [];

// Compile-time check that the public and native reserved-key unions stay aligned.
const _assertReservedKeysMatch: (k: PromptReservedKey) => NativeReservedKey = (k) => k;
void _assertReservedKeysMatch;

function endOf(text: string): PromptSelection {
  return { start: text.length, end: text.length };
}

/** Tokenizes `text` with `prompt` into UTF-16 `PromptTokenSpec` records for the native bridge. */
export function tokenizePromptSpecs(
  prompt: PromptLanguage | undefined,
  text: string,
  phase: PromptPhase,
): PromptTokenSpec[] {
  if (!prompt || text.length === 0) return [];
  return readPromptTokens(prompt, text, phase).map((token) => ({
    id: `${token.start}:${token.title}`,
    kind: token.kind,
    label: token.label,
    text: text.slice(token.start, token.end),
    title: token.title,
    startUtf16: token.start,
    endUtf16: token.end,
  }));
}

/** Maps Paseo theme colors to `PaseoPromptEditorView` / `PaseoPromptTextView` pill props. */
export function promptPillThemeProps(theme: Theme): GpuiPromptPillColors {
  return {
    filePillBackgroundColor: theme.colors.interactionHighlight,
    filePillTextColor: theme.colors.foreground,
    accentPillBackgroundColor: theme.colors.promptAccentFill,
    accentPillTextColor: theme.colors.promptAccent,
    pillOutlineColor: theme.colors.borderFocus,
  };
}

/** Maps Paseo theme tokens to `PaseoPromptTextView` pill, selection, match, and tooltip props. */
export function promptTextThemeProps(theme: Theme): GpuiPromptTextThemeProps {
  return {
    ...promptPillThemeProps(theme),
    fontFamily: theme.fontFamily.ui,
    fontSize: theme.fontSize.content,
    textColor: theme.colors.foreground,
    selectionColor: theme.colors.terminal.selectionBackground,
    matchHighlightColor: theme.colors.statusWarningTint,
    // Active match paints over the pill label, so keep it translucent with an opaque outline.
    activeMatchHighlightColor: hexColorWithAlpha(theme.colors.statusWarning, 0.35),
    activeMatchOutlineColor: theme.colors.statusWarning,
    tooltipBackgroundColor: theme.colors.popover,
    tooltipTextColor: theme.colors.popoverForeground,
    tooltipBorderColor: theme.colors.border,
  };
}

/** Resolves font/color/line-height defaults for `PaseoPromptTextView` matching surrounding chat text. */
export function resolvePromptTextTypography(
  flatStyle: TextStyle | undefined,
  defaults: Pick<GpuiPromptTextThemeProps, "fontFamily" | "fontSize" | "textColor">,
): GpuiPromptTextTypography {
  const fontSize =
    typeof flatStyle?.fontSize === "number" && flatStyle.fontSize > 0
      ? flatStyle.fontSize
      : defaults.fontSize;
  const lineHeight =
    typeof flatStyle?.lineHeight === "number" && flatStyle.lineHeight > 0
      ? flatStyle.lineHeight
      : Math.round(fontSize * 1.4);
  const fontFamily =
    typeof flatStyle?.fontFamily === "string" && flatStyle.fontFamily.length > 0
      ? flatStyle.fontFamily
      : defaults.fontFamily;
  const textColor =
    typeof flatStyle?.color === "string" && flatStyle.color.length > 0
      ? flatStyle.color
      : defaults.textColor;
  return { fontFamily, fontSize, lineHeight, textColor };
}

/** Copies only box-layout properties from a flattened `TextStyle` for the native host `View`. */
export function extractPromptTextViewStyle(
  flatStyle: TextStyle | undefined,
): ViewStyle | undefined {
  if (!flatStyle) return undefined;
  const viewStyle: ViewStyle = {};
  let hasAny = false;
  const copy = <K extends keyof ViewStyle & keyof TextStyle>(key: K) => {
    const value = flatStyle[key];
    if (value !== undefined) {
      viewStyle[key] = value as ViewStyle[K];
      hasAny = true;
    }
  };
  copy("alignSelf");
  copy("flex");
  copy("flexGrow");
  copy("flexShrink");
  copy("margin");
  copy("marginBottom");
  copy("marginEnd");
  copy("marginHorizontal");
  copy("marginLeft");
  copy("marginRight");
  copy("marginStart");
  copy("marginTop");
  copy("marginVertical");
  copy("maxWidth");
  copy("minWidth");
  copy("opacity");
  copy("padding");
  copy("paddingBottom");
  copy("paddingEnd");
  copy("paddingHorizontal");
  copy("paddingLeft");
  copy("paddingRight");
  copy("paddingStart");
  copy("paddingTop");
  copy("paddingVertical");
  copy("width");
  return hasAny ? viewStyle : undefined;
}

type PendingCommand = (commands: GpuiPromptEditorCommands) => void;

/**
 * Stateful controller behind `prompt-editor.gpui.tsx`.
 *
 * Mirrors the latest known snapshot/focus state for synchronous `PromptEditorHandle` reads,
 * queues handle calls made before the native view attaches, re-tokenizes via `PromptLanguage`
 * on user typing and `prompt` identity changes, and keeps all handle calls silent.
 */
export interface GpuiPromptCodec {
  encodeTokens(tokens: readonly PromptTokenSpec[]): string;
  parseFiles(filesJson: string): PromptPastedLocalFile[];
}

export class GpuiPromptEditorController {
  readonly handle: PromptEditorHandle;
  private props: PromptEditorProps;
  private readonly codec: GpuiPromptCodec;
  private commands: GpuiPromptEditorCommands | null = null;
  private snapshot: PromptSnapshot;
  private focused = false;
  private pendingFocus = false;
  private pendingCommands: PendingCommand[] = [];
  private appliedDocumentKey: string;
  private appliedResetKey: string;
  private appliedPrompt: PromptLanguage | undefined;
  private lastTokensJson: string;

  constructor(initialProps: PromptEditorProps, codec: GpuiPromptCodec) {
    this.props = initialProps;
    this.codec = codec;
    const text = normalizeLineBreaks(initialProps.initialText);
    this.snapshot = { text, selection: endOf(text) };
    this.appliedDocumentKey = initialProps.documentKey;
    this.appliedResetKey = initialProps.resetKey;
    this.appliedPrompt = initialProps.prompt;
    this.lastTokensJson = codec.encodeTokens(
      tokenizePromptSpecs(initialProps.prompt, text, "editing"),
    );

    this.handle = {
      focus: () => {
        if (this.commands) {
          this.commands.focus();
          return;
        }
        this.pendingFocus = true;
      },
      blur: () => {
        this.pendingFocus = false;
        this.commands?.blur();
      },
      isFocused: () => this.focused,
      getText: () => this.snapshot.text,
      getSnapshot: () => ({
        text: this.snapshot.text,
        selection: { ...this.snapshot.selection },
      }),
      replaceText: (
        rawText: string,
        rawSelection?: PromptSelection,
        options?: PromptReplaceOptions,
      ) => {
        const nextText = normalizeLineBreaks(rawText);
        const selection = normalizeSelection(rawText, rawSelection ?? endOf(rawText));
        const undoable = options?.undoable !== false;
        const tokens = tokenizePromptSpecs(this.props.prompt, nextText, "editing");
        this.snapshot = { text: nextText, selection };
        this.lastTokensJson = this.codec.encodeTokens(tokens);
        this.runOrQueue((commands) => {
          commands.replaceText(nextText, tokens, selection, undoable);
        });
      },
      setSelection: (rawSelection: PromptSelection) => {
        const selection = normalizeSelection(this.snapshot.text, rawSelection);
        this.snapshot = { text: this.snapshot.text, selection };
        this.runOrQueue((commands) => {
          commands.setSelection(selection.start, selection.end);
        });
      },
      reset: () => {
        this.snapshot = { text: "", selection: { start: 0, end: 0 } };
        this.lastTokensJson = "[]";
        this.runOrQueue((commands) => {
          commands.reset("", []);
        });
      },
    };
  }

  attach(commands: GpuiPromptEditorCommands | null): void {
    this.commands = commands;
    if (!commands) return;
    const queued = this.pendingCommands.splice(0);
    for (const run of queued) {
      run(commands);
    }
    if (this.pendingFocus) {
      this.pendingFocus = false;
      commands.focus();
    }
  }

  update(props: PromptEditorProps): void {
    this.props = props;
    const documentChanged = props.documentKey !== this.appliedDocumentKey;
    const resetChanged = props.resetKey !== this.appliedResetKey;
    const promptChanged = props.prompt !== this.appliedPrompt;

    if (documentChanged || resetChanged) {
      this.appliedDocumentKey = props.documentKey;
      this.appliedResetKey = props.resetKey;
      this.appliedPrompt = props.prompt;
      const text = normalizeLineBreaks(props.initialText);
      this.snapshot = { text, selection: endOf(text) };
      this.lastTokensJson = this.codec.encodeTokens(
        tokenizePromptSpecs(props.prompt, text, "editing"),
      );
      // Native `update_config` reloads `initialText` + `initialTokensJson` on key change.
      // Drop queued calls targeting the previous document.
      this.pendingCommands = [];
      if (documentChanged) {
        this.pendingFocus = false;
        this.focused = false;
      }
      return;
    }

    if (promptChanged) {
      this.appliedPrompt = props.prompt;
      const text = this.snapshot.text;
      const tokens = tokenizePromptSpecs(props.prompt, text, "editing");
      this.lastTokensJson = this.codec.encodeTokens(tokens);
      // Always push when the language identity changes so a previous IME-dropped call recovers.
      this.runOrQueue((commands) => {
        commands.setTokens(text, tokens);
      });
    }
  }

  readonly onChangeText = (text: string): void => {
    this.snapshot = { ...this.snapshot, text };
    if (this.props.prompt) {
      const tokens = tokenizePromptSpecs(this.props.prompt, text, "editing");
      const tokensJson = this.codec.encodeTokens(tokens);
      if (tokensJson !== "[]" || this.lastTokensJson !== "[]") {
        this.lastTokensJson = tokensJson;
        this.commands?.setTokens(text, tokens);
      }
    }
    this.props.onChangeText(text);
  };

  readonly onSelectionChange = (start: number, end: number): void => {
    const selection: PromptSelection = { start, end };
    this.snapshot = { ...this.snapshot, selection };
    this.props.onSelectionChange(selection);
  };

  readonly onKeyPress = (nativeEvent: GpuiKeyPressEvent): void => {
    const snapshot: PromptSnapshot = {
      text: nativeEvent.text,
      selection: { start: nativeEvent.selectionStart, end: nativeEvent.selectionEnd },
    };
    this.snapshot = snapshot;
    const event: PromptKeyEvent = {
      key: nativeEvent.key,
      shiftKey: nativeEvent.shiftKey,
      altKey: nativeEvent.altKey,
      ctrlKey: nativeEvent.ctrlKey,
      metaKey: nativeEvent.metaKey,
      snapshot,
      preventDefault: () => {
        // Already intercepted synchronously on the UI thread via reserveEnter / reservedKeys.
      },
    };
    this.props.onKeyPress?.(event);
  };

  readonly onPaste = (nativeEvent: GpuiPasteEvent): void => {
    const onPaste = this.props.onPaste;
    const result = onPaste
      ? onPaste({
          text: nativeEvent.text,
          html: null,
          files: this.codec.parseFiles(nativeEvent.filesJson).map((file) => ({
            kind: "uri" as const,
            uri: file.uri,
            fileName: file.fileName,
            fileSize: file.fileSize,
            type: file.type,
          })),
        })
      : nativeEvent.text;
    this.commands?.applyPaste(nativeEvent.pasteSeq, result ?? "");
  };

  readonly onPasteError = (message: string): void => {
    this.props.onPasteError?.(message);
  };

  readonly onFocus = (): void => {
    this.focused = true;
    this.props.onFocus();
  };

  readonly onBlur = (): void => {
    this.focused = false;
    this.props.onBlur();
  };

  readonly onRenderedLinesChange = (lines: number): void => {
    this.props.onRenderedLinesChange?.(lines);
  };

  private runOrQueue(command: PendingCommand): void {
    if (this.commands) {
      command(this.commands);
      return;
    }
    this.pendingCommands.push(command);
  }
}
