import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CredentialStorage } from "./internal/credential-storage";

export type { CredentialStorage };

/**
 * Key-value storage for secrets. A browser, and the Electron renderer, has no secret store, so
 * values live in localStorage under the same key as before. SECURITY.md covers why.
 */
export const credentialStorage: CredentialStorage = AsyncStorage;
