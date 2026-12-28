import { TurboModuleRegistry } from "react-native";
import { createClipboard } from "./clipboard-ops";

export const {
  getStringAsync,
  setStringAsync,
  hasStringAsync,
  hasImageAsync,
  getImageAsync,
  setImageAsync,
} = createClipboard(TurboModuleRegistry.getEnforcing("Clipboard"));
