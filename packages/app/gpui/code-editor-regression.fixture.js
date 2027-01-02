/* oxlint-disable import/no-unassigned-import, react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop -- Minimal code editor native regression scene. */
import "./bootstrap";
import "../src/styles/unistyles";
import React, { useEffect, useState } from "react";
import { AppRegistry, Platform, Text, View } from "react-native";
import { UnistylesRuntime } from "react-native-unistyles";
import { CodeEditorView } from "../../paseo-code-editor/src";
import { KeyboardRoot, subscribeHardwareKeyboard } from "../src/keyboard";
import { UnistylesProvider } from "./adapters/unistyles";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const isMac = Platform.OS === "macos";
const APP_SHORTCUTS = [
  { code: "KeyS", shift: false, alt: false, ctrl: !isMac, meta: isMac },
  { code: "KeyF", shift: false, alt: false, ctrl: !isMac, meta: isMac },
  { code: "KeyK", shift: false, alt: false, ctrl: !isMac, meta: isMac },
];

const INITIAL_TEXT = "hello world";

function CodeEditorRegression() {
  const [text, setText] = useState(INITIAL_TEXT);
  const [focused, setFocused] = useState(false);
  const [appShortcuts, setAppShortcuts] = useState([]);

  useEffect(() => {
    return subscribeHardwareKeyboard((event) => {
      if (event.phase !== "down") return;
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (!mod || event.altKey || event.shiftKey) return;
      if (event.code === "KeyS" || event.code === "KeyF" || event.code === "KeyK") {
        setAppShortcuts((prev) => [...prev, event.code]);
      }
    });
  }, []);

  return (
    <UnistylesProvider>
      <KeyboardRoot>
        <View style={{ flex: 1, padding: 12, gap: 8, backgroundColor: "#181b1a" }}>
          <Text testID="editor-text">{JSON.stringify(text)}</Text>
          <Text testID="editor-focused">{String(focused)}</Text>
          <Text testID="app-shortcuts">{appShortcuts.join(",")}</Text>
          <View style={{ flex: 1, minHeight: 240 }}>
            <CodeEditorView
              testID="code-editor"
              presented
              initialContent={INITIAL_TEXT}
              initialContentRevision={1}
              lineSeparator="\n"
              language="typescript"
              softWrap={false}
              vimEnabled={false}
              appearance="{}"
              appShortcuts={APP_SHORTCUTS}
              onEditorChange={(event) => setText(event.nativeEvent.text)}
              onEditorFocusChange={(event) => setFocused(event.nativeEvent.focused)}
              style={{ flex: 1 }}
            />
          </View>
        </View>
      </KeyboardRoot>
    </UnistylesProvider>
  );
}

AppRegistry.registerComponent("Paseo", () => CodeEditorRegression);
