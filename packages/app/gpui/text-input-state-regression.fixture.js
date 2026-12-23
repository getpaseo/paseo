/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import React, { useEffect, useRef, useState } from "react";
import { AppRegistry, View } from "react-native";
import { TextInput } from "react-native-unistyles/components/native/TextInput";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { UnistylesProvider } from "./adapters/unistyles";
import { hasFocusedTextInput } from "@/keyboard";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

const waitFrame = () => new Promise((resolve) => requestAnimationFrame(resolve));

async function waitFor(predicate, description, attempts = 120) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (predicate()) return;
    await waitFrame();
  }
  throw new Error(`timed out waiting for ${description}`);
}

function isInputMeasurable(input) {
  let measurable = false;
  input?.measureInWindow?.((_x, _y, width, height) => {
    measurable = width > 0 && height > 0;
  });
  return measurable;
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function describe(error) {
  return error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
}

function TextInputStateRegression() {
  const [phase, setPhase] = useState("mounted");
  const inputRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    async function run() {
      await waitFor(
        () => isInputMeasurable(inputRef.current),
        "mounted TextInput to have positive layout dimensions",
      );
      if (cancelled) return;

      assert(
        typeof TextInput.State?.currentlyFocusedInput === "function",
        "Unistyles TextInput.State.currentlyFocusedInput is not published",
      );
      assert(hasFocusedTextInput() === false, "expected unfocused input to report false");
      console.log("TEXT_INPUT_STATE_REGRESSION_PASS unfocused");

      inputRef.current.focus();
      await waitFor(
        () => TextInput.State.currentlyFocusedInput() != null && hasFocusedTextInput() === true,
        "focused TextInput to be reported through TextInput.State and hasFocusedTextInput()",
      );
      console.log("TEXT_INPUT_STATE_REGRESSION_PASS focused");

      setPhase("hidden");
      await waitFor(
        () => hasFocusedTextInput() === false,
        "display:none input to report false",
      ).catch((error) => {
        const retained = TextInput.State.currentlyFocusedInput() != null;
        throw new Error(`${error.message} (currentlyFocusedInput=${retained})`);
      });
      const hiddenRetained = TextInput.State.currentlyFocusedInput() != null;
      console.log(`TEXT_INPUT_STATE_REGRESSION_PASS hidden retained=${hiddenRetained}`);

      setPhase("refocus");
      await waitFor(
        () => isInputMeasurable(inputRef.current),
        "refocused TextInput to have positive layout dimensions",
      );
      inputRef.current.focus();
      await waitFor(
        () => TextInput.State.currentlyFocusedInput() != null && hasFocusedTextInput() === true,
        "refocused TextInput to be reported again",
      );
      console.log("TEXT_INPUT_STATE_REGRESSION_PASS refocus");

      setPhase("unmounted");
      await waitFor(
        () => inputRef.current == null && hasFocusedTextInput() === false,
        "unmounted input to report false",
      ).catch((error) => {
        const retained = TextInput.State.currentlyFocusedInput() != null;
        throw new Error(`${error.message} (currentlyFocusedInput=${retained})`);
      });
      const unmountedRetained = TextInput.State.currentlyFocusedInput() != null;
      console.log(`TEXT_INPUT_STATE_REGRESSION_PASS unmounted retained=${unmountedRetained}`);

      console.log("TEXT_INPUT_STATE_REGRESSION_COMPLETE");
    }
    run().catch((error) => {
      if (!cancelled) {
        console.error(`TEXT_INPUT_STATE_REGRESSION_FAIL ${describe(error)}`);
      }
    });
    return () => {
      cancelled = true;
    };
  }, []);

  return (
    <View style={styles.root}>
      {phase !== "unmounted" ? (
        <View style={phase === "hidden" ? styles.hidden : styles.visible}>
          <TextInput ref={inputRef} style={styles.input} placeholder="focus test" />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, padding: 24 },
  visible: { display: "flex" },
  hidden: { display: "none" },
  input: { width: 240, height: 36 },
});

AppRegistry.registerComponent(
  "Paseo",
  () => () =>
    React.createElement(UnistylesProvider, null, React.createElement(TextInputStateRegression)),
);
