import { TurboModuleRegistry } from "react-native";
const clipboard = TurboModuleRegistry.getEnforcing("Clipboard");
export const getStringAsync = () => clipboard.getString();
export async function setStringAsync(value) {
  clipboard.setString(value);
  return true;
}
export async function hasStringAsync() {
  return (await getStringAsync()).length > 0;
}
export async function hasImageAsync() {
  return clipboard.hasImage();
}
export async function getImageAsync(options) {
  const format = options?.format;
  const image = format ? await clipboard.getImage(format) : await clipboard.getImage();
  if (!image) {
    return null;
  }
  return {
    data: `data:${image.mimeType};base64,${image.data}`,
    size: { width: image.width, height: image.height },
  };
}
export async function setImageAsync(base64Image) {
  return clipboard.setImage(base64Image);
}
