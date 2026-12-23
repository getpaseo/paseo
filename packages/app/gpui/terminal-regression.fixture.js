/* oxlint-disable import/no-unassigned-import, react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop -- Minimal terminal native regression scene. */
import "./bootstrap";
import React, { useEffect, useState } from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import {
  GhosttyTerminalView,
  NativeGhosttyTerminal,
  toExactArrayBuffer,
} from "../../paseo-ghostty-terminal/src";
import { CSI, DARK, LIGHT, OUTPUT } from "./terminal-regression-scene";

const FONT = "'JetBrains Mono', Menlo, 'DejaVu Sans Mono', monospace";
const encoder = new TextEncoder();

function write(sessionId, text) {
  NativeGhosttyTerminal.writeOutput(sessionId, toExactArrayBuffer(encoder.encode(text)));
}

async function createSession(sessionId, cols, rows, output) {
  await NativeGhosttyTerminal.createSession(sessionId, {
    cols,
    rows,
    characterWidths: "graphemes",
    scrollbackLines: 100,
    theme: DARK,
  });
  write(sessionId, output);
}

const THEMES = { dark: DARK, light: LIGHT };
// DECSCUSR: the steady block, bar and underline.
const CURSOR_STYLES = { block: 2, bar: 6, underline: 4 };

function Button({ testID, onPress }) {
  return (
    <Pressable testID={testID} onPress={onPress} style={{ padding: 4, backgroundColor: "#888888" }}>
      <Text style={{ fontSize: 11 }}>{testID}</Text>
    </Pressable>
  );
}

function TerminalRegression() {
  // What the views report, for the test to read.
  const [hasSelection, setHasSelection] = useState(false);
  const [input, setInput] = useState("");
  const [composed, setComposed] = useState("");

  useEffect(() => {
    void createSession("scene", 80, 24, OUTPUT);
    // A cursor on the "b".
    void createSession("cursor", 12, 2, `abc${CSI}1;2H`);
    // A program that asks for button presses, reported as SGR sequences.
    void createSession("mouse", 40, 3, `${CSI}?25l${CSI}?1000h${CSI}?1006hmouse`);
    // A prompt for an input method to compose at.
    void createSession("ime", 24, 2, "$ ");
    return () => {
      NativeGhosttyTerminal.destroySession("scene");
      NativeGhosttyTerminal.destroySession("cursor");
      NativeGhosttyTerminal.destroySession("mouse");
      NativeGhosttyTerminal.destroySession("ime");
    };
  }, []);

  return (
    <View style={{ flex: 1, padding: 8, gap: 8, backgroundColor: "#808080" }}>
      <View testID="scene" style={{ width: 720, height: 480 }}>
        <GhosttyTerminalView
          sessionId="scene"
          fontFamily={FONT}
          fontSize={14}
          presented
          onTerminalSelectionChange={(event) => setHasSelection(event.nativeEvent.hasSelection)}
          style={{ flex: 1 }}
        />
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View testID="cursor" style={{ width: 160, height: 48 }}>
          <GhosttyTerminalView
            sessionId="cursor"
            fontFamily={FONT}
            fontSize={14}
            presented
            style={{ flex: 1 }}
          />
        </View>
        <View testID="mouse" style={{ width: 360, height: 48 }}>
          <GhosttyTerminalView
            sessionId="mouse"
            fontFamily={FONT}
            fontSize={14}
            presented
            onTerminalInput={(event) => {
              const { data } = event.nativeEvent;
              setInput((sent) => sent + data);
            }}
            style={{ flex: 1 }}
          />
        </View>
        <View testID="ime" style={{ width: 240, height: 48 }}>
          <GhosttyTerminalView
            sessionId="ime"
            fontFamily={FONT}
            fontSize={14}
            presented
            onTerminalInput={(event) => {
              const { data } = event.nativeEvent;
              setComposed((sent) => sent + data);
            }}
            style={{ flex: 1 }}
          />
        </View>
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        {Object.entries(CURSOR_STYLES).map(([name, style]) => (
          <Button
            key={name}
            testID={`cursor-${name}`}
            onPress={() => write("cursor", `${CSI}${style} q`)}
          />
        ))}
        {Object.entries(THEMES).map(([name, theme]) => (
          <Button
            key={name}
            testID={`theme-${name}`}
            onPress={() => {
              NativeGhosttyTerminal.setTheme("scene", theme);
              NativeGhosttyTerminal.setTheme("cursor", theme);
              NativeGhosttyTerminal.setTheme("ime", theme);
            }}
          />
        ))}
        <Text testID="selection">{String(hasSelection)}</Text>
        <Text testID="input">{JSON.stringify(input)}</Text>
        <Text testID="composed">{JSON.stringify(composed)}</Text>
      </View>
    </View>
  );
}

AppRegistry.registerComponent("Paseo", () => TerminalRegression);
