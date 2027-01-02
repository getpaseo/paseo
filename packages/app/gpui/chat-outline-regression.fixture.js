/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import React, { useCallback, useMemo, useState } from "react";
import { AppRegistry, Pressable, ScrollView, Text, View } from "react-native";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import {
  ActionRegistryProvider,
  createActionRegistry,
  createActionScopeStore,
} from "../src/actions";
import { createActivePromptPublisher } from "../src/agent-stream/chat-outline/model";
import { ChatOutlineRail } from "../src/agent-stream/chat-outline/rail";
import {
  createKeybindingRegistry,
  KeybindingRegistryProvider,
  KeyboardRoot,
} from "../src/keyboard";
import { useKeyboardShortcuts } from "../src/keyboard/use-shortcuts";
import { WindowLayoutProvider } from "../src/window-layout";
import { UnistylesProvider } from "./adapters/unistyles";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const SHORT_COUNT = 24;
const LONG_COUNT = 100;
const TRANSCRIPT_LINES = Array.from({ length: 200 }, (_, index) => `Transcript line ${index + 1}`);

const NOOP = () => undefined;
const NEVER_CLAIM = () => false;

function makePrompts(count) {
  return Array.from({ length: count }, (_, index) => ({
    seq: (index + 1) * 10,
    timestamp: new Date(Date.UTC(2026, 11, 7, 9, index)).toISOString(),
    preview: `Prompt ${index + 1}: check how the outline behaves on turn ${index + 1} of a long chat`,
  }));
}

function toggleTheme() {
  UnistylesRuntime.setTheme(UnistylesRuntime.themeName === "dark" ? "light" : "dark");
}

function Shortcuts() {
  useKeyboardShortcuts({
    enabled: true,
    isMobile: false,
    badgeModifierKey: null,
    claimKeyDown: NEVER_CLAIM,
    keyUp: NOOP,
    blur: NOOP,
    handled: NOOP,
  });
  return null;
}

// The outline over a chat that scrolls, as the agent stream mounts it. The buttons sit to the right
// of the pane, away from everything the tests point at.
function ChatOutlineRegression() {
  const [count, setCount] = useState(SHORT_COUNT);
  const [jumps, setJumps] = useState([]);
  const [activePrompt] = useState(createActivePromptPublisher);
  const prompts = useMemo(() => makePrompts(count), [count]);
  const handleJump = useCallback(
    (seq) => {
      setJumps((current) => [...current, seq]);
      activePrompt.publish(seq);
    },
    [activePrompt],
  );
  const showShort = useCallback(() => setCount(SHORT_COUNT), []);
  const showLong = useCallback(() => setCount(LONG_COUNT), []);

  return (
    <View testID="scene" style={styles.root}>
      <Shortcuts />
      <View testID="chat-pane" style={styles.pane}>
        <ScrollView testID="transcript" style={styles.transcript}>
          {TRANSCRIPT_LINES.map((line) => (
            <Text key={line} style={styles.line}>
              {line}
            </Text>
          ))}
        </ScrollView>
        <ChatOutlineRail
          prompts={prompts}
          activePrompt={activePrompt}
          onJumpToPrompt={handleJump}
        />
      </View>
      <View style={styles.controls}>
        <Pressable testID="show-short" onPress={showShort}>
          <Text style={styles.line}>Short</Text>
        </Pressable>
        <Pressable testID="show-long" onPress={showLong}>
          <Text style={styles.line}>Long</Text>
        </Pressable>
        <Pressable testID="toggle-theme" onPress={toggleTheme}>
          <Text style={styles.line}>Theme</Text>
        </Pressable>
        <Text testID="jumps" style={styles.line}>
          {JSON.stringify(jumps)}
        </Text>
      </View>
    </View>
  );
}

function ChatOutlineRoot() {
  const [registries] = useState(() => {
    const scopes = createActionScopeStore();
    const actions = createActionRegistry({ scopes });
    const keybindings = createKeybindingRegistry({ actions, scopes });
    return { actions, scopes, keybindings };
  });

  return (
    <UnistylesProvider>
      <KeyboardRoot>
        <ActionRegistryProvider actions={registries.actions} scopes={registries.scopes}>
          <KeybindingRegistryProvider keybindings={registries.keybindings}>
            <SafeAreaProvider>
              <WindowLayoutProvider>
                <ChatOutlineRegression />
              </WindowLayoutProvider>
            </SafeAreaProvider>
          </KeybindingRegistryProvider>
        </ActionRegistryProvider>
      </KeyboardRoot>
    </UnistylesProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: { flex: 1, flexDirection: "row", backgroundColor: theme.colors.surface0 },
  pane: { width: 960, height: "100%" },
  transcript: { flex: 1, paddingLeft: 420 },
  line: { height: 24, fontSize: 14, color: theme.colors.foreground },
  controls: { flex: 1, gap: theme.spacing[4], padding: theme.spacing[4] },
}));

AppRegistry.registerComponent("Paseo", () => ChatOutlineRoot);
