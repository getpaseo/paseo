import { BackHandler, Platform } from "react-native";

/**
 * The system Back press as overlays consume it.
 *
 * `subscribe` registers a listener and returns its removal. The listener returns `true` when it
 * claims the press. Listeners are offered the press newest-first, so each overlay holds its
 * subscription only while it is active on screen.
 */
export interface BackPressSource {
  subscribe(onBackPress: () => boolean): () => void;
}

/**
 * Android's hardware Back press.
 *
 * iOS and web have no such press, and `react-native-web`'s `BackHandler` logs an error as soon as
 * anything subscribes, so nothing is registered off Android.
 */
export const systemBackPress: BackPressSource = {
  subscribe(onBackPress) {
    if (Platform.OS !== "android") return () => {};
    const subscription = BackHandler.addEventListener("hardwareBackPress", onBackPress);
    return () => subscription.remove();
  },
};
