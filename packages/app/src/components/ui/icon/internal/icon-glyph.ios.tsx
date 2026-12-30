import { SymbolView } from "expo-symbols";
import { Platform } from "react-native";
import { createSymbolGlyph } from "./symbol-glyph";

export const IconGlyph = createSymbolGlyph({ SymbolView, iosVersion: String(Platform.Version) });
