export const ASYNC_STORAGE_SUBDIR = "paseo-gpui/storage";

export function getAsyncStorageDirectory(appDataDir) {
  return `${appDataDir}/${ASYNC_STORAGE_SUBDIR}`;
}

export function getAsyncStorageFilePath(appDataDir, hashedKey) {
  return `${getAsyncStorageDirectory(appDataDir)}/${hashedKey}.json`;
}

export function parseAsyncStorageRecord(raw) {
  const parsed = JSON.parse(raw);
  return parsed && typeof parsed === "object" && typeof parsed.value === "string"
    ? parsed.value
    : null;
}
