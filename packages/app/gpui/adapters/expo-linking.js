import { Linking } from "react-native";
import { NativeModule } from "expo-modules-core/src/polyfill/CoreModule";
import { createDesktopLinking } from "./expo-linking-ops";

export default createDesktopLinking({ linking: Linking, NativeModule });
