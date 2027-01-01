export type {
  MarkdownRenderers,
  CodeBlockRendererProps,
  BlockquoteRendererProps,
  LinkRendererProps,
} from './types/MarkdownRenderers';
export type { LinkVariantStyle, LinkPillStyle } from './types/MarkdownStyle';
export type { LinkPillContent } from './types/MarkdownTextProps';
export type {
  LinkContextMenuItem,
  LinkRecognition,
} from './types/MarkdownTextProps';
export { default as EnrichedMarkdownText } from './native/EnrichedMarkdownText';
export function isMarkdownParserReady(): boolean {
  return true;
}
export function preloadMarkdownParser(): Promise<void> {
  return Promise.resolve();
}
export function getLoadedKaTeX(): null {
  return null;
}
export function registerKaTeXStyleLoader(
  _loader: () => Promise<void> | void
): void {}
export type {
  EnrichedMarkdownTextProps,
  StreamingConfig,
  MarkdownStyle,
  Md4cFlags,
  ContextMenuItem as TextContextMenuItem,
  SelectionMenuConfig as TextSelectionMenuConfig,
  SelectionMenuPluralLabels as TextSelectionMenuPluralLabels,
} from './native/EnrichedMarkdownText';
export type {
  LinkPressEvent,
  LinkLongPressEvent,
  LinkContextMenuEvent,
  LinkHoverEvent,
  FindResultEvent,
  ImagePressEvent,
  ImageContextMenuEvent,
  TaskListItemPressEvent,
  CopyPressEvent,
  LatexErrorEvent,
  CodeBlockPressEvent,
} from './types/events';
export type {
  AccessibilityLabels,
  ResolvedAccessibilityLabels,
} from './types/AccessibilityLabels';
export {
  DEFAULT_ACCESSIBILITY_LABELS,
  resolveAccessibilityLabels,
} from './accessibilityLabelDefaults';

export { EnrichedMarkdownTextInput } from './EnrichedMarkdownTextInput';
import { createCodeHighlighter, type CodeHighlighter } from './codeHighlighter';
export type {
  EnrichedMarkdownTextInputProps,
  EnrichedMarkdownTextInputInstance,
  MarkdownTextInputStyle,
  StyleState,
  ContextMenuItem,
  InputSelectionMenuConfig,
  FormatMenuConfig,
  MarkdownShortcutsConfig,
  OnKeyPressEvent,
  OnLinkDetected,
  OnStartMentionEvent,
  OnChangeMentionEvent,
  OnEndMentionEvent,
  CaretRect,
  HeadingLevel,
  HeadingStyle,
} from './EnrichedMarkdownTextInput';

export type {
  CodeHighlighter,
  CodeHighlightSpan,
} from './codeHighlighter';
export type { CodeHighlightRole } from './codeHighlightRoles';

/** Rejects in a build that lacks the native module. */
export function loadCodeHighlighter(): Promise<CodeHighlighter> {
  return import('./NativeCodeHighlighter').then((module) =>
    createCodeHighlighter(module.default)
  );
}
