import AsyncStorage from "@react-native-async-storage/async-storage";
import type { CredentialStorage } from "./internal/credential-storage";

export type { CredentialStorage };

/**
 * Key-value storage for secrets. The GPUI desktop app has no secret store adapter, so values stay
 * in its AsyncStorage files under the same key as before, as on Electron. SECURITY.md covers why.
 */
export const credentialStorage: CredentialStorage = AsyncStorage;
