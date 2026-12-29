import { StyleSheet } from "react-native-unistyles";
import { getInitialThemeResolution } from "./initial-theme";
import type { REGISTERED_THEMES } from "./theme";

const { themes, unistylesSettings } = getInitialThemeResolution();

StyleSheet.configure({
  themes,
  breakpoints: {
    xs: 0,
    sm: 576,
    md: 600,
    lg: 992,
    xl: 1200,
  },
  settings: unistylesSettings,
});

// Type augmentation for TypeScript
type AppThemes = typeof REGISTERED_THEMES;

interface AppBreakpoints {
  xs: number;
  sm: number;
  md: number;
  lg: number;
  xl: number;
}

declare module "react-native-unistyles" {
  export interface UnistylesThemes extends AppThemes {}
  export interface UnistylesBreakpoints extends AppBreakpoints {}
}
