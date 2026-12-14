import * as DocumentPicker from "expo-document-picker";
import { File } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import type {
  PickFilesOptions,
  PickImagesOptions,
  PickedFile,
  PickedImage,
} from "@getpaseo/plugin/client/react-native";
import { toPickedFile, toPickedImage } from "./picked-media";

class PluginImagePermissionError extends Error {
  constructor() {
    super("Photo library access is not allowed.");
    this.name = "PluginImagePermissionError";
  }
}

export async function pickFiles(options: PickFilesOptions = {}): Promise<PickedFile[]> {
  const result = await DocumentPicker.getDocumentAsync({
    multiple: options.multiple === true,
    copyToCacheDirectory: true,
  });
  if (result.canceled) return [];
  return result.assets.map((asset) =>
    toPickedFile({
      fileName: asset.name,
      mimeType: asset.mimeType,
      byteLength: asset.size ?? new File(asset.uri).size,
      readBytes: async (offset, length) => {
        const handle = new File(asset.uri).open();
        try {
          handle.offset = offset;
          return handle.readBytes(length);
        } finally {
          handle.close();
        }
      },
    }),
  );
}

export async function pickImages(options: PickImagesOptions = {}): Promise<PickedImage[]> {
  const permission = await ImagePicker.requestMediaLibraryPermissionsAsync();
  if (!permission.granted) throw new PluginImagePermissionError();
  const multiple = options.multiple === true;
  const result = await ImagePicker.launchImageLibraryAsync({
    mediaTypes: ["images"],
    allowsMultipleSelection: multiple,
    ...(multiple && options.limit ? { selectionLimit: options.limit } : {}),
    base64: true,
  });
  return result.canceled ? [] : result.assets.flatMap((asset) => toPickedImage(asset) ?? []);
}
