/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { useCallback, useEffect, useState } from "react";
import { AppRegistry, Modal, Pressable, Text, TextInput, View } from "react-native";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { CoreActionsProvider } from "../src/core-actions";
import {
  KeyboardRoot,
  dispatchTopOverlayKeyDown,
  subscribeHardwareKeyboard,
  useOverlayRegistration,
} from "../src/keyboard";
import { UnistylesProvider } from "./adapters/unistyles";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const INITIAL_TITLE = "Initial Title";
const DEFAULT_OVERLAY_KEYS = ["Escape"];

function useEscapeOverlay(onEscape, keys = DEFAULT_OVERLAY_KEYS) {
  const onKeyDown = useCallback(
    (event) => {
      if (event.code === "Escape" || event.key === "Escape") {
        onEscape();
        return true;
      }
      return false;
    },
    [onEscape],
  );
  return useOverlayRegistration({
    active: true,
    layer: 100,
    manageFocus: true,
    keys,
    onKeyDown,
  });
}

function CommandCenterOverlay({ onOpenRename, onOverlayEscape, onRequestClose }) {
  const [query, setQuery] = useState("");
  const overlay = useEscapeOverlay(onOverlayEscape, ["Escape", "Enter"]);

  return (
    <Modal visible transparent animationType="none" onRequestClose={onRequestClose}>
      <View style={styles.backdrop}>
        <View
          ref={overlay.ref}
          testID="cc-dialog"
          role="dialog"
          aria-modal
          tabIndex={-1}
          style={styles.dialog}
        >
          <Text style={styles.label}>Command Center</Text>
          <TextInput
            testID="cc-input"
            autoFocus
            value={query}
            onChangeText={setQuery}
            onSubmitEditing={onOpenRename}
            placeholder="Type a command..."
            style={styles.input}
          />
        </View>
      </View>
    </Modal>
  );
}

function RenameOverlay({ onSubmit, onOverlayEscape, onRequestClose }) {
  const [value, setValue] = useState(INITIAL_TITLE);
  const overlay = useEscapeOverlay(onOverlayEscape);

  const handleSubmit = useCallback(() => {
    // Match RenameModal: keep modal open when title is unchanged.
    if (value === INITIAL_TITLE) {
      return;
    }
    onSubmit(value);
  }, [onSubmit, value]);

  return (
    <Modal visible transparent animationType="none" onRequestClose={onRequestClose}>
      <View style={styles.backdrop}>
        <View
          ref={overlay.ref}
          testID="rename-dialog"
          role="dialog"
          aria-modal
          tabIndex={-1}
          style={styles.dialog}
        >
          <Text style={styles.label}>Rename</Text>
          <TextInput
            testID="rename-input"
            autoFocus
            value={value}
            onChangeText={setValue}
            onSubmitEditing={handleSubmit}
            style={styles.input}
          />
          <Pressable testID="rename-submit-btn" onPress={handleSubmit} style={styles.button}>
            <Text style={styles.buttonText}>Save</Text>
          </Pressable>
        </View>
      </View>
    </Modal>
  );
}

// Sibling View (no <Modal> wrapper) so Tab isolation depends strictly on `aria-modal`
// being forwarded to `accessibilityViewIsModal` by View.desktop.js.
function AriaModalSibling({ onOverlayEscape, onPressClose }) {
  const [text, setText] = useState("modal");
  const overlay = useEscapeOverlay(onOverlayEscape);

  return (
    <View
      ref={overlay.ref}
      testID="aria-modal-dialog"
      role="dialog"
      aria-modal
      tabIndex={-1}
      style={styles.dialog}
    >
      <Text style={styles.label}>Isolated Dialog</Text>
      <TextInput
        testID="aria-modal-input"
        autoFocus
        value={text}
        onChangeText={setText}
        style={styles.input}
      />
      <Pressable testID="aria-modal-close-btn" onPress={onPressClose} style={styles.button}>
        <Text style={styles.buttonText}>Close</Text>
      </Pressable>
    </View>
  );
}

function UnfocusedKeyboardRegression() {
  const [plainValue, setPlainValue] = useState("");
  const [activeOverlay, setActiveOverlay] = useState("none");
  const [cmdkCount, setCmdkCount] = useState(0);
  const [overlayEscapeCount, setOverlayEscapeCount] = useState(0);
  const [requestCloseCount, setRequestCloseCount] = useState(0);
  const [renamedTitle, setRenamedTitle] = useState(INITIAL_TITLE);
  const [plainSubmitCount, setPlainSubmitCount] = useState(0);

  const handleOverlayEscape = useCallback(() => {
    setOverlayEscapeCount((count) => count + 1);
    setActiveOverlay("none");
  }, []);

  const handleRequestClose = useCallback(() => {
    setRequestCloseCount((count) => count + 1);
    setActiveOverlay("none");
  }, []);

  const handleCloseAriaModal = useCallback(() => {
    setActiveOverlay("none");
  }, []);

  const handleOpenRename = useCallback(() => {
    // Synchronous handoff mirroring CommandCenter -> Rename agent in one React batch.
    setActiveOverlay("rename");
  }, []);

  const handleRenameSubmit = useCallback((nextTitle) => {
    setRenamedTitle(nextTitle);
    setActiveOverlay("none");
  }, []);

  const handleOpenAriaModal = useCallback(() => {
    setActiveOverlay("aria-modal");
  }, []);

  const handlePlainSubmit = useCallback(() => {
    setPlainSubmitCount((count) => count + 1);
  }, []);

  useEffect(() => {
    return subscribeHardwareKeyboard((event) => {
      if (event.phase !== "down") {
        return;
      }
      const synthetic = {
        key: event.key,
        code: event.code,
        repeat: event.repeat,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        isComposing: event.isComposing,
        preventDefault() {},
        stopPropagation() {},
      };
      if (dispatchTopOverlayKeyDown(synthetic)) {
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.code === "KeyK") {
        setCmdkCount((count) => count + 1);
        setActiveOverlay("command-center");
      }
    });
  }, []);

  return (
    <KeyboardRoot>
      <View testID="scene" style={styles.root}>
        <View style={styles.statusRow}>
          <Text testID="cmdk-count">{String(cmdkCount)}</Text>
          <Text testID="overlay-escape-count">{String(overlayEscapeCount)}</Text>
          <Text testID="request-close-count">{String(requestCloseCount)}</Text>
          <Text testID="active-overlay">{activeOverlay}</Text>
          <Text testID="renamed-title">{renamedTitle}</Text>
          <Text testID="plain-submit-count">{String(plainSubmitCount)}</Text>
        </View>
        <View style={styles.controls}>
          <Pressable testID="bg-btn-1" style={styles.button}>
            <Text style={styles.buttonText}>Background 1</Text>
          </Pressable>
          <TextInput
            testID="plain-input"
            value={plainValue}
            onChangeText={setPlainValue}
            onSubmitEditing={handlePlainSubmit}
            placeholder="Plain single-line input"
            style={styles.input}
          />
          <Pressable testID="bg-btn-2" onPress={handleOpenAriaModal} style={styles.button}>
            <Text style={styles.buttonText}>Open aria-modal</Text>
          </Pressable>
        </View>
        {activeOverlay === "command-center" ? (
          <CommandCenterOverlay
            onOpenRename={handleOpenRename}
            onOverlayEscape={handleOverlayEscape}
            onRequestClose={handleRequestClose}
          />
        ) : null}
        {activeOverlay === "rename" ? (
          <RenameOverlay
            onSubmit={handleRenameSubmit}
            onOverlayEscape={handleOverlayEscape}
            onRequestClose={handleRequestClose}
          />
        ) : null}
        {activeOverlay === "aria-modal" ? (
          <AriaModalSibling
            onOverlayEscape={handleOverlayEscape}
            onPressClose={handleCloseAriaModal}
          />
        ) : null}
      </View>
    </KeyboardRoot>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 24, gap: 16, backgroundColor: "#141414" },
  statusRow: { flexDirection: "row", gap: 16 },
  controls: { flexDirection: "row", gap: 12, alignItems: "center" },
  backdrop: {
    flex: 1,
    justifyContent: "center",
    alignItems: "center",
    backgroundColor: "rgba(0, 0, 0, 0.45)",
  },
  dialog: {
    padding: 20,
    gap: 12,
    borderRadius: 8,
    backgroundColor: "#222222",
    width: 360,
  },
  label: { color: "#f2f2f2", fontSize: 16 },
  input: {
    width: 280,
    height: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: "#555555",
    color: "#ffffff",
  },
  button: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 6,
    backgroundColor: "#333333",
  },
  buttonText: { color: "#ffffff" },
});

const queryClient = new QueryClient();

function UnfocusedKeyboardRegressionRoot() {
  return (
    <UnistylesProvider>
      <QueryClientProvider client={queryClient}>
        <CoreActionsProvider>
          <UnfocusedKeyboardRegression />
        </CoreActionsProvider>
      </QueryClientProvider>
    </UnistylesProvider>
  );
}

AppRegistry.registerComponent("Paseo", () => UnfocusedKeyboardRegressionRoot);
