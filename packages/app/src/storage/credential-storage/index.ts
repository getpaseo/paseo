import AsyncStorage from "@react-native-async-storage/async-storage";
import { type CredentialStorage, createCredentialStorage } from "./internal/credential-storage";
import { secureStoreVault } from "./internal/secure-store-vault";

export type { CredentialStorage };

/**
 * Key-value storage for secrets: the iOS Keychain or the Android Keystore. A value an older build
 * wrote to AsyncStorage under the same key moves in on its first read.
 */
// COMPAT(plainCredentialStorage): added in v0.18.3, remove after 2027-06-01; then export the vault.
export const credentialStorage: CredentialStorage = createCredentialStorage({
  vault: secureStoreVault,
  plainStorage: AsyncStorage,
});
