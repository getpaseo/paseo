import fs, { paths, promises } from "@react-native-gpui/fs";
import { createFileSystem } from "./file-system-ops";

export const {
  cacheDirectory,
  documentDirectory,
  EncodingType,
  Paths,
  getInfoAsync,
  makeDirectoryAsync,
  copyAsync,
  moveAsync,
  readAsStringAsync,
  writeAsStringAsync,
  deleteAsync,
  readDirectoryAsync,
  File,
  Directory,
  createDownloadResumable,
} = createFileSystem({ fs, promises, paths });
