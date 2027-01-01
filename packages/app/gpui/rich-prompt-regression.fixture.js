/* oxlint-disable import/no-unassigned-import, react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop -- Minimal rich prompt GPUI native regression scene. */
import "./bootstrap";
import "../src/styles/unistyles";
import React, { useCallback, useRef, useState } from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import {
  PromptTextView,
  encodePromptHighlightRanges,
  encodePromptTokens,
} from "../../paseo-rich-prompt/src";
import { PromptEditor, PromptText, createPromptLanguage } from "../src/rich-text";
import { KeyboardRoot } from "../src/keyboard";
import { UnistylesProvider } from "./adapters/unistyles";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const BASE_PROMPT = createPromptLanguage({
  atStart: [{ name: "review", kind: "command" }],
  inline: [{ name: "tdd", kind: "skill" }],
});

const EXTENDED_PROMPT = createPromptLanguage({
  atStart: [
    { name: "review", kind: "command" },
    { name: "deploy", kind: "command" },
  ],
  inline: [{ name: "tdd", kind: "skill" }],
});

const INITIAL_RICH_TEXT = '/review @"packages/app/src/main.ts" /tdd ';
const SENT_EOF_TEXT = '/review @"packages/app/src/main.ts" /tdd';
const HIGHLIGHT_SOURCE = 'Check @"packages/app/src/main.ts" please';
const HIGHLIGHT_TOKENS = encodePromptTokens([
  {
    id: "6:packages/app/src/main.ts",
    kind: "file",
    label: "main.ts",
    text: '@"packages/app/src/main.ts"',
    title: "packages/app/src/main.ts",
    startUtf16: 6,
    endUtf16: 33,
  },
]);
// Matches the hidden directory "packages/app" inside the abbreviated file pill.
const HIGHLIGHT_RANGES = encodePromptHighlightRanges([{ startUtf16: 8, endUtf16: 20 }]);

const RESERVED_KEYS = ["ArrowUp", "ArrowDown", "Tab", "Enter", "Escape", "Mod+Enter"];

const themedPromptStyles = StyleSheet.create((theme) => ({
  text: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.content,
  },
}));

// Mirrors `PromptBody` inside `message.tsx`: holds a Unistyles `style` object and does
// not re-render when the theme flips, relying on `PromptText` to resolve live values.
const MemoizedThemedPrompt = React.memo(function MemoizedThemedPrompt({ prompt }) {
  return (
    <PromptText
      testID="sent-themed"
      source="Theme switch text stays readable"
      prompt={prompt}
      style={themedPromptStyles.text}
    />
  );
});

function Button({ id, label, onPress }) {
  return (
    <Pressable
      testID={id}
      onPress={onPress}
      style={{
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 4,
        backgroundColor: "#334155",
      }}
    >
      <Text style={{ fontSize: 11, color: "#f8fafc" }}>{label}</Text>
    </Pressable>
  );
}

function RichPromptRegression() {
  const editorRef = useRef(null);
  const [themeName, setThemeName] = useState("dark");
  const [prompt, setPrompt] = useState(BASE_PROMPT);
  const [docKey, setDocKey] = useState("doc-a");
  const [resetKey, setResetKey] = useState("doc-a:0");
  const [initialText, setInitialText] = useState(INITIAL_RICH_TEXT);
  const [changeCount, setChangeCount] = useState(0);
  const [selectionCount, setSelectionCount] = useState(0);
  const [lastText, setLastText] = useState(INITIAL_RICH_TEXT);
  const [lastKey, setLastKey] = useState("none");
  const [lastPaste, setLastPaste] = useState("none");
  const [focused, setFocused] = useState(false);
  const [handleFocused, setHandleFocused] = useState("unset");
  const [lines, setLines] = useState(1);
  const [consumePaste, setConsumePaste] = useState(false);
  const [highlightActive, setHighlightActive] = useState(-1);

  // Hold the wrapper background and text color constant so theme assertions prove
  // the native views themselves updated their Unistyles pill colors.
  const bg = "#1e2120";
  const fg = "#fafafa";
  const muted = "#717574";
  const selBg = "rgba(255, 255, 255, 0.2)";

  const appearance = {
    fontFamily: "Inter",
    fontSize: 15,
    lineHeight: 21,
    textColor: fg,
    placeholderColor: muted,
    caretColor: fg,
    selectionColor: selBg,
  };

  const toggleTheme = useCallback(() => {
    setThemeName((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      UnistylesRuntime.setTheme(next);
      return next;
    });
  }, []);

  const handleChangeText = useCallback((text) => {
    setChangeCount((c) => c + 1);
    setLastText(text);
  }, []);

  const handleSelectionChange = useCallback(() => {
    setSelectionCount((c) => c + 1);
  }, []);

  const switchDocument = useCallback(() => {
    setInitialText("Doc B plain text");
    setDocKey("doc-b");
    setResetKey("doc-b:0");
  }, []);

  const handleKeyPress = useCallback(
    (event) => {
      const mods = [
        event.metaKey ? "meta" : "",
        event.ctrlKey ? "ctrl" : "",
        event.altKey ? "alt" : "",
        event.shiftKey ? "shift" : "",
      ]
        .filter(Boolean)
        .join("+");
      setLastKey(
        `${mods ? `${mods}+` : ""}${event.key}|${event.snapshot.text}|${event.snapshot.selection.start}-${event.snapshot.selection.end}`,
      );
      if (event.key === "Escape") {
        // Switch documents while the editor remains focused (no button focus steal).
        switchDocument();
      } else if (event.key === "Tab") {
        setHandleFocused(String(editorRef.current?.isFocused() ?? false));
        setLastKey(
          `Tab|${editorRef.current?.getSnapshot().text ?? ""}|${editorRef.current?.getSnapshot().selection.start ?? -1}-${editorRef.current?.getSnapshot().selection.end ?? -1}`,
        );
      }
      event.preventDefault();
    },
    [switchDocument],
  );

  const handlePaste = useCallback(
    (paste) => {
      setLastPaste(`${paste.text}|files:${paste.files.length}`);
      if (consumePaste) return null;
      return `PASTED:${paste.text}`;
    },
    [consumePaste],
  );

  return (
    <UnistylesProvider>
      <KeyboardRoot>
        <View style={{ flex: 1, padding: 12, gap: 10, backgroundColor: bg }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Button id="btn-toggle-theme" label="Theme" onPress={toggleTheme} />
            <Button
              id="btn-replace-silent"
              label="ReplaceSilent"
              onPress={() => {
                editorRef.current?.replaceText('/deploy @"src/b.ts" ', undefined, {
                  undoable: false,
                });
              }}
            />
            <Button
              id="btn-replace-undoable"
              label="ReplaceUndoable"
              onPress={() => {
                editorRef.current?.replaceText('/review @"src/c.ts" ', undefined, {
                  undoable: true,
                });
              }}
            />
            <Button
              id="btn-reset-handle"
              label="ResetHandle"
              onPress={() => editorRef.current?.reset()}
            />
            <Button
              id="btn-extend-prompt"
              label="ExtendPrompt"
              onPress={() => setPrompt(EXTENDED_PROMPT)}
            />
            <Button id="btn-switch-doc" label="SwitchDoc" onPress={switchDocument} />
            <Button
              id="btn-check-focus"
              label="CheckFocus"
              onPress={() => setHandleFocused(String(editorRef.current?.isFocused() ?? false))}
            />
            <Button
              id="btn-toggle-consume-paste"
              label="ConsumePaste"
              onPress={() => setConsumePaste((v) => !v)}
            />
            <Button
              id="btn-toggle-highlight"
              label="Highlight"
              onPress={() => setHighlightActive((v) => (v === 0 ? -1 : 0))}
            />
          </View>

          <Text testID="state-theme" style={{ fontSize: 11, color: fg }}>
            {themeName}
          </Text>
          <Text testID="state-change-count" style={{ fontSize: 11, color: fg }}>
            {String(changeCount)}
          </Text>
          <Text testID="state-selection-count" style={{ fontSize: 11, color: fg }}>
            {String(selectionCount)}
          </Text>
          <Text testID="state-last-text" style={{ fontSize: 11, color: fg }}>
            {JSON.stringify(lastText)}
          </Text>
          <Text testID="state-last-key" style={{ fontSize: 11, color: fg }}>
            {lastKey}
          </Text>
          <Text testID="state-last-paste" style={{ fontSize: 11, color: fg }}>
            {lastPaste}
          </Text>
          <Text testID="state-focused" style={{ fontSize: 11, color: fg }}>
            {String(focused)}
          </Text>
          <Text testID="state-handle-focused" style={{ fontSize: 11, color: fg }}>
            {handleFocused}
          </Text>
          <Text testID="state-lines" style={{ fontSize: 11, color: fg }}>
            {String(lines)}
          </Text>

          <View
            testID="editor-box"
            style={{
              width: 420,
              padding: 8,
              borderWidth: 1,
              borderColor: "#434645",
              backgroundColor: bg,
            }}
          >
            <PromptEditor
              ref={editorRef}
              testID="prompt-editor"
              initialText={initialText}
              resetKey={resetKey}
              documentKey={docKey}
              placeholder="Write a prompt..."
              accessibilityLabel="Prompt editor"
              editable
              autoFocus={false}
              minHeight={33}
              maxHeight={160}
              fullscreen={false}
              appearance={appearance}
              trailingInset={0}
              reserveEnter
              reservedKeys={RESERVED_KEYS}
              onChangeText={handleChangeText}
              onSelectionChange={handleSelectionChange}
              onKeyPress={handleKeyPress}
              onPaste={handlePaste}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              onRenderedLinesChange={setLines}
              prompt={prompt}
            />
          </View>

          <View style={{ width: 420, gap: 6, backgroundColor: bg }}>
            <View testID="sent-rich-box" style={{ width: 420, backgroundColor: bg }}>
              <PromptText
                testID="sent-rich"
                source={SENT_EOF_TEXT}
                prompt={prompt}
                style={{ fontSize: 15, color: fg }}
              />
            </View>
            <View testID="sent-plain-box" style={{ width: 420, backgroundColor: bg }}>
              <PromptText
                testID="sent-plain"
                source="Just plain sent text without any pills"
                prompt={prompt}
                style={{ fontSize: 15, color: fg }}
              />
            </View>
            <View testID="sent-themed-box" style={{ width: 420, backgroundColor: "#2a2d2c" }}>
              <MemoizedThemedPrompt prompt={prompt} />
            </View>
            <View testID="highlight-box" style={{ width: 420, backgroundColor: bg }}>
              <PromptTextView
                testID="highlight-prompt-text"
                source={HIGHLIGHT_SOURCE}
                tokensJson={HIGHLIGHT_TOKENS}
                highlightRangesJson={HIGHLIGHT_RANGES}
                activeHighlightIndex={highlightActive}
                fontFamily="Inter"
                fontSize={15}
                lineHeight={21}
                textColor={fg}
                selectionColor={selBg}
                matchHighlightColor="rgba(192, 150, 100, 0.25)"
                activeMatchHighlightColor="rgba(192, 150, 100, 0.55)"
                activeMatchOutlineColor="#c09664"
                filePillBackgroundColor="rgba(255, 255, 255, 0.08)"
                filePillTextColor={fg}
                accentPillBackgroundColor="rgba(124, 203, 160, 0.16)"
                accentPillTextColor="#7ccba0"
                pillOutlineColor="#7ccba0"
              />
            </View>
          </View>
        </View>
      </KeyboardRoot>
    </UnistylesProvider>
  );
}

AppRegistry.registerComponent("Paseo", () => RichPromptRegression);
