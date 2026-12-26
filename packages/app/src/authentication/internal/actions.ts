import { Linking } from "react-native";
import * as Clipboard from "expo-clipboard";
export async function openAuthenticationUrl(url: string): Promise<void> {
  await Linking.openURL(url);
}
export const copyAuthenticationValue = (value: string) => Clipboard.setStringAsync(value);
