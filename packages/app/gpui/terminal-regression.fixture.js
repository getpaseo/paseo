/* oxlint-disable import/no-unassigned-import, react-perf/jsx-no-new-function-as-prop, react-perf/jsx-no-new-object-as-prop -- Minimal terminal native regression scene. */
import "./bootstrap";
import "../src/styles/unistyles";
import React, { useEffect, useRef, useState } from "react";
import { I18nextProvider } from "react-i18next";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { UnistylesProvider } from "./adapters/unistyles";
import {
  GhosttyTerminalView,
  NativeGhosttyTerminal,
  toExactArrayBuffer,
} from "../../paseo-ghostty-terminal/src";
import { i18n } from "../src/i18n/i18next";
import { PaneFind } from "../src/pane-find";
import TerminalEmulator from "../src/components/terminal-emulator";
import {
  CSI,
  DARK,
  FIND_GRID,
  FIND_OUTPUT,
  LIGHT,
  LINK_OUTPUT,
  OUTPUT,
} from "./terminal-regression-scene";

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
// What the app claims so that Find's keystroke reaches it on Linux.
const FIND_SHORTCUT = { code: "KeyF", shift: false, alt: false, ctrl: true, meta: false };
const APP_SHORTCUTS = [FIND_SHORTCUT];
const SEARCH_STEPS = { "find-needle": "current", "find-next": "next", "find-previous": "previous" };
// DECSCUSR: the steady block, bar and underline.
const CURSOR_STYLES = { block: 2, bar: 6, underline: 4 };

function Button({ testID, onPress }) {
  return (
    <Pressable testID={testID} onPress={onPress} style={{ padding: 4, backgroundColor: "#888888" }}>
      <Text style={{ fontSize: 11 }}>{testID}</Text>
    </Pressable>
  );
}

function TerminalRegression({ onTheme }) {
  // What the views report, for the test to read.
  const [hasSelection, setHasSelection] = useState(false);
  const [input, setInput] = useState("");
  const [composed, setComposed] = useState("");
  const [found, setFound] = useState(null);
  // What the searched terminal sends its program, and the keys it leaves to the app.
  const [typed, setTyped] = useState("");
  const [appKeys, setAppKeys] = useState("");

  useEffect(() => {
    const subscription = NativeGhosttyTerminal.onSearchResult(setFound);
    return () => subscription.remove();
  }, []);

  useEffect(() => {
    void createSession("scene", 80, 24, OUTPUT);
    // A cursor on the "b".
    void createSession("cursor", 12, 2, `abc${CSI}1;2H`);
    // A program that asks for button presses, reported as SGR sequences.
    void createSession("mouse", 40, 3, `${CSI}?25l${CSI}?1000h${CSI}?1006hmouse`);
    // A prompt for an input method to compose at.
    void createSession("ime", 24, 2, "$ ");
    void createSession("find", FIND_GRID.cols, FIND_GRID.rows, FIND_OUTPUT);
    return () => {
      NativeGhosttyTerminal.destroySession("scene");
      NativeGhosttyTerminal.destroySession("cursor");
      NativeGhosttyTerminal.destroySession("mouse");
      NativeGhosttyTerminal.destroySession("ime");
      NativeGhosttyTerminal.destroySession("find");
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
              NativeGhosttyTerminal.setTheme("find", theme);
              onTheme(theme);
            }}
          />
        ))}
        <Text testID="selection">{String(hasSelection)}</Text>
        <Text testID="input">{JSON.stringify(input)}</Text>
        <Text testID="composed">{JSON.stringify(composed)}</Text>
      </View>
      <View style={{ flexDirection: "row", gap: 8 }}>
        <View
          testID="find"
          style={{ width: 240, height: 100 }}
          onKeyDown={(event) => {
            const { code, ctrlKey } = event.nativeEvent;
            setAppKeys((keys) => keys + (ctrlKey ? `ctrl+${code};` : ""));
          }}
        >
          <GhosttyTerminalView
            sessionId="find"
            fontFamily={FONT}
            fontSize={14}
            presented
            appShortcuts={APP_SHORTCUTS}
            onTerminalInput={(event) => {
              const { data } = event.nativeEvent;
              setTyped((sent) => sent + data);
            }}
            style={{ flex: 1 }}
          />
        </View>
        {Object.entries(SEARCH_STEPS).map(([testID, step]) => (
          <Button
            key={testID}
            testID={testID}
            onPress={() => NativeGhosttyTerminal.search("find", "needle", step)}
          />
        ))}
        <Button testID="find-clear" onPress={() => NativeGhosttyTerminal.clearSearch("find")} />
        <Button testID="find-output" onPress={() => write("find", "\r\nneedle again\r\n$ ")} />
        <Text testID="found">{JSON.stringify(found)}</Text>
        <Text testID="typed">{JSON.stringify(typed)}</Text>
        <Text testID="app-keys">{appKeys}</Text>
      </View>
    </View>
  );
}

// The scene's colors in the form the app's theme takes.
function appTheme({ foreground, background, cursor, ansi }) {
  const hex = (color) => `#${color.toString(16).padStart(6, "0")}`;
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
  const bright = names.map((name) => `bright${name[0].toUpperCase()}${name.slice(1)}`);
  return {
    ...Object.fromEntries([...names, ...bright].map((name, index) => [name, hex(ansi[index])])),
    foreground: hex(foreground),
    background: hex(background),
    cursor: hex(cursor),
    cursorAccent: hex(background),
    selectionBackground: "rgba(128, 128, 128, 0.3)",
    selectionForeground: hex(foreground),
  };
}

// The app's own terminal, in a workspace that has one file.
function LinkScene({ theme }) {
  const terminal = useRef(null);
  const [opened, setOpened] = useState("");
  const report = (target) => setOpened((all) => `${all}${target};`);
  return (
    <View style={{ position: "absolute", top: 240, left: 744, gap: 8 }}>
      <View testID="links" style={{ width: 206, height: 80 }}>
        <TerminalEmulator
          ref={terminal}
          streamKey="links"
          supportsTerminalInputModeReplay
          characterWidths="graphemes"
          scrollbackLines={100}
          terminalTheme={appTheme(theme)}
          fontFamily={FONT}
          fontSize={14}
          onRendererReadyChange={({ isReady }) => {
            if (isReady) terminal.current.writeOutput(encoder.encode(LINK_OUTPUT));
          }}
          onResolveLocalFileLink={({ text }) =>
            text === "src/app.ts:3" ? { raw: text, path: "src/app.ts", lineStart: 3 } : null
          }
          onOpenLocalFileLink={({ path, lineStart }, disposition) =>
            report(`${disposition} ${path}:${lineStart}`)
          }
          onOpenExternalUrl={report}
        />
      </View>
      <Text testID="opened">{JSON.stringify(opened)}</Text>
    </View>
  );
}

// The Find widget a searched terminal shows, for the keys its input takes.
function PaneFindScene() {
  const [open, setOpen] = useState(false);
  const [steps, setSteps] = useState("");
  return (
    <View style={{ position: "absolute", top: 8, right: 8, alignItems: "flex-end", gap: 8 }}>
      <Button testID="pane-find-open" onPress={() => setOpen(true)} />
      <Text testID="pane-find-steps">{JSON.stringify(steps)}</Text>
      {open ? (
        <PaneFind
          query="needle"
          status="1 of 3"
          canNavigate
          onQueryChange={() => {}}
          onNext={() => setSteps((taken) => `${taken}next;`)}
          onPrevious={() => setSteps((taken) => `${taken}previous;`)}
          onClose={() => setOpen(false)}
        />
      ) : null}
    </View>
  );
}

function Scenes() {
  const [theme, setTheme] = useState(DARK);
  return (
    <View style={{ flex: 1 }}>
      <TerminalRegression onTheme={setTheme} />
      <LinkScene theme={theme} />
      <PaneFindScene />
    </View>
  );
}

AppRegistry.registerComponent("Paseo", () => () => (
  <UnistylesProvider>
    <I18nextProvider i18n={i18n}>
      <Scenes />
    </I18nextProvider>
  </UnistylesProvider>
));
