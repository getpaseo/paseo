import { Platform } from "react-native";
import type { ShortcutOs } from "@/utils/format-shortcut";

// The GPUI runtime reports the host as `Platform.OS`: "macos", "linux" or "windows".
export function getShortcutOs(): ShortcutOs {
  return Platform.OS === "macos" ? "mac" : "non-mac";
}
