/* oxlint-disable import/no-unassigned-import -- Install runtime globals before app modules evaluate. */
import "./bootstrap";
import "../src/styles/unistyles";
import React, { useCallback, useState } from "react";
import { AppRegistry, Pressable, Text, View } from "react-native";
import { StyleSheet, UnistylesRuntime } from "react-native-unistyles";
import { UnistylesProvider } from "./adapters/unistyles";
import { StartupSplashScreen } from "../src/screens/startup-splash-screen";

UnistylesRuntime.setAdaptiveThemes(false);
UnistylesRuntime.setTheme("dark");

function SplashScreenRegression() {
  const [mode, setMode] = useState("dark");

  const toggleTheme = useCallback(() => {
    setMode((prev) => {
      const next = prev === "dark" ? "light" : "dark";
      UnistylesRuntime.setTheme(next);
      return next;
    });
  }, []);

  return (
    <View testID="scene" style={styles.root}>
      <StartupSplashScreen />
      <View testID="surface0-reference" style={styles.surface0Reference} />
      <Pressable testID="toggle-theme" onPress={toggleTheme} style={styles.toggleButton}>
        <Text>{mode}</Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  root: {
    flex: 1,
    backgroundColor: theme.colors.surface0,
  },
  surface0Reference: {
    position: "absolute",
    top: 8,
    left: 8,
    width: 8,
    height: 8,
    backgroundColor: theme.colors.surface0,
  },
  toggleButton: {
    position: "absolute",
    top: 8,
    left: 32,
    width: 64,
    height: 24,
    alignItems: "center",
    justifyContent: "center",
  },
}));

AppRegistry.registerComponent(
  "Paseo",
  () => () =>
    React.createElement(UnistylesProvider, null, React.createElement(SplashScreenRegression)),
);
