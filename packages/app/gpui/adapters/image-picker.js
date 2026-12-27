import { dialog, promises } from "@react-native-gpui/fs";
import { pathToFileUri } from "./file-uri";
// Desktop access is granted for each selection by the system file dialog.
export const PermissionStatus = {
  GRANTED: "granted",
  DENIED: "denied",
  UNDETERMINED: "undetermined",
};
const permission = { status: "granted", granted: true, canAskAgain: true, expires: "never" };
export const requestMediaLibraryPermissionsAsync = async () => permission;
export const useMediaLibraryPermissions = () => [permission, requestMediaLibraryPermissionsAsync];
// There is no camera to open. Report it as denied, as the F-Droid expo-camera stand-in does.
const cameraPermission = {
  status: "denied",
  granted: false,
  canAskAgain: false,
  expires: "never",
};
export const requestCameraPermissionsAsync = async () => cameraPermission;
export const useCameraPermissions = () => [cameraPermission, requestCameraPermissionsAsync];
export const launchCameraAsync = async () => {
  throw new Error("The camera is not available in the GPUI build.");
};
export const getPendingResultAsync = async () => null;
export async function launchImageLibraryAsync(options = {}) {
  const paths = await dialog.open({
    multiple: options.allowsMultipleSelection,
    filters: [{ name: "Images", extensions: ["png", "jpg", "jpeg"] }],
  });
  return {
    canceled: !paths.length,
    assets: await Promise.all(
      paths.map(async (path) => ({
        uri: pathToFileUri(path),
        fileName: path.split("/").at(-1),
        fileSize: (await promises.stat(path)).size,
        mimeType: /\.png$/i.test(path) ? "image/png" : "image/jpeg",
      })),
    ),
  };
}
