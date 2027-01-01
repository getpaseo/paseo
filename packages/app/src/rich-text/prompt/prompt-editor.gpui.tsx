import {
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useState,
  type ComponentProps,
  type ReactElement,
} from "react";
import type { ViewStyle } from "react-native";
import { withUnistyles } from "react-native-unistyles";
// The package is not an npm workspace; the GPUI host autolinks it by path.
import {
  PromptEditorView,
  createPromptEditorCommands,
  encodePromptTokens,
  parsePasteFiles,
  type PromptEditorViewRef,
} from "../../../../paseo-rich-prompt/src";
import {
  EMPTY_RESERVED_KEYS,
  GpuiPromptEditorController,
  promptPillThemeProps,
  tokenizePromptSpecs,
  type GpuiPromptCodec,
  type GpuiPromptPillColors,
} from "../internal/gpui-prompt-adapter";
import { normalizeLineBreaks } from "../prompt/text-change";
import type { PromptEditorProps } from "./types";

const PROMPT_CODEC: GpuiPromptCodec = {
  parseFiles: parsePasteFiles,
};

type NativeProps = ComponentProps<typeof PromptEditorView>;

const NORMAL_STYLE: ViewStyle = { width: "100%", flexShrink: 1 };
const FULLSCREEN_STYLE: ViewStyle = { width: "100%", flex: 1, minHeight: 0 };

type ThemedEditorProps = PromptEditorProps & { pillTheme: GpuiPromptPillColors };

function GpuiPromptEditor({ pillTheme, ...props }: ThemedEditorProps): ReactElement {
  const [controller] = useState(() => new GpuiPromptEditorController(props, PROMPT_CODEC));

  useLayoutEffect(() => {
    controller.update(props);
  });

  useImperativeHandle(props.ref, () => controller.handle, [controller]);

  const setViewRef = useCallback(
    (node: PromptEditorViewRef | null) => {
      controller.attach(node ? createPromptEditorCommands(node) : null);
    },
    [controller],
  );

  const initialText = useMemo(() => normalizeLineBreaks(props.initialText), [props.initialText]);
  const initialTokensJson = useMemo(
    () => encodePromptTokens(tokenizePromptSpecs(props.prompt, initialText, "editing")),
    [initialText, props.prompt],
  );

  const handleChangeText = useCallback<NonNullable<NativeProps["onChangeText"]>>(
    ({ nativeEvent }) => controller.onChangeText(nativeEvent.text),
    [controller],
  );
  const handleSelectionChange = useCallback<NonNullable<NativeProps["onSelectionChange"]>>(
    ({ nativeEvent }) => controller.onSelectionChange(nativeEvent.start, nativeEvent.end),
    [controller],
  );
  const handleKeyPress = useCallback<NonNullable<NativeProps["onKeyPress"]>>(
    ({ nativeEvent }) => controller.onKeyPress(nativeEvent),
    [controller],
  );
  const handlePaste = useCallback<NonNullable<NativeProps["onPaste"]>>(
    ({ nativeEvent }) => controller.onPaste(nativeEvent),
    [controller],
  );
  const handlePasteError = useCallback<NonNullable<NativeProps["onPasteError"]>>(
    ({ nativeEvent }) => controller.onPasteError(nativeEvent.message),
    [controller],
  );
  const handleFocus = useCallback<NonNullable<NativeProps["onFocus"]>>(
    () => controller.onFocus(),
    [controller],
  );
  const handleBlur = useCallback<NonNullable<NativeProps["onBlur"]>>(
    () => controller.onBlur(),
    [controller],
  );
  const handleRenderedLinesChange = useCallback<NonNullable<NativeProps["onRenderedLinesChange"]>>(
    ({ nativeEvent }) => controller.onRenderedLinesChange(nativeEvent.lines),
    [controller],
  );

  return (
    <PromptEditorView
      ref={setViewRef}
      style={props.fullscreen ? FULLSCREEN_STYLE : NORMAL_STYLE}
      testID={props.testID}
      initialText={initialText}
      initialTokensJson={initialTokensJson}
      resetKey={props.resetKey}
      documentKey={props.documentKey}
      placeholder={props.placeholder}
      accessibilityLabel={props.accessibilityLabel}
      editable={props.editable}
      autoFocus={props.autoFocus}
      minHeight={props.minHeight}
      maxHeight={props.maxHeight}
      fullscreen={props.fullscreen}
      trailingInset={props.trailingInset}
      fontFamily={props.appearance.fontFamily}
      fontSize={props.appearance.fontSize}
      lineHeight={props.appearance.lineHeight}
      textColor={props.appearance.textColor}
      placeholderColor={props.appearance.placeholderColor}
      caretColor={props.appearance.caretColor}
      selectionColor={props.appearance.selectionColor}
      filePillBackgroundColor={pillTheme.filePillBackgroundColor}
      filePillTextColor={pillTheme.filePillTextColor}
      accentPillBackgroundColor={pillTheme.accentPillBackgroundColor}
      accentPillTextColor={pillTheme.accentPillTextColor}
      pillOutlineColor={pillTheme.pillOutlineColor}
      reserveEnter={props.reserveEnter}
      reservedKeys={props.reservedKeys ?? EMPTY_RESERVED_KEYS}
      hasOnPaste={Boolean(props.onPaste)}
      reportRenderedLines={Boolean(props.onRenderedLinesChange)}
      onChangeText={handleChangeText}
      onSelectionChange={handleSelectionChange}
      onKeyPress={props.onKeyPress ? handleKeyPress : undefined}
      onPaste={props.onPaste ? handlePaste : undefined}
      onPasteError={props.onPasteError ? handlePasteError : undefined}
      onFocus={handleFocus}
      onBlur={handleBlur}
      onRenderedLinesChange={props.onRenderedLinesChange ? handleRenderedLinesChange : undefined}
    />
  );
}

const ThemedGpuiPromptEditor = withUnistyles(GpuiPromptEditor);

const editorPillTheme = (theme: Parameters<typeof promptPillThemeProps>[0]) => ({
  pillTheme: promptPillThemeProps(theme),
});

export function PromptEditor(props: PromptEditorProps): ReactElement {
  return <ThemedGpuiPromptEditor {...props} uniProps={editorPillTheme} />;
}
