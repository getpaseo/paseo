import * as SecureStore from "expo-secure-store";
import type { CredentialStorage } from "./credential-storage";

// Readable after the first unlock so background work can reconnect; never restored to another device.
const OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY,
};

/**
 * SecureStore accepts only `[A-Za-z0-9._-]` in keys. Every other character, and `_` itself,
 * becomes `_` plus four hex digits, so distinct keys stay distinct.
 */
export function toVaultKey(key: string): string {
  return key.replace(
    /[^A-Za-z0-9.-]/g,
    (char) => `_${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

/** The iOS Keychain or the Android Keystore, through expo-secure-store. */
export const secureStoreVault: CredentialStorage = {
  getItem: (key) => SecureStore.getItemAsync(toVaultKey(key), OPTIONS),
  setItem: (key, value) => SecureStore.setItemAsync(toVaultKey(key), value, OPTIONS),
  removeItem: (key) => SecureStore.deleteItemAsync(toVaultKey(key), OPTIONS),
};
