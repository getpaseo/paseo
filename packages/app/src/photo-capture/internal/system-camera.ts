import * as ImagePicker from "expo-image-picker";
import { renderPickedImage } from "@/hooks/render-picked-image";
import type { SystemCamera } from "./capture";

const JPEG_QUALITY = 0.85;

export const systemCamera: SystemCamera = {
  requestAccess: async () => (await ImagePicker.requestCameraPermissionsAsync()).granted,

  takePhoto: async () => {
    // Below quality 1, Expo decodes the full photo on Android to compress it, and saveJpeg would
    // then decode it a second time. One 50 megapixel decode already takes about 200 MB.
    const result = await ImagePicker.launchCameraAsync({ mediaTypes: ["images"], quality: 1 });
    return result.canceled ? null : result.assets[0];
  },

  saveJpeg: (uri, size) =>
    renderPickedImage(uri, { format: "jpeg", compress: JPEG_QUALITY, resize: size }),
};
