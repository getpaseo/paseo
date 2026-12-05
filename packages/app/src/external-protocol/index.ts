import { isNative } from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import { getMobileExternalProtocolRuntime } from "./internal/mobile-policy";

export { ExternalProtocolPromptSheet } from "./external-protocol-prompt-sheet";

export interface ExternalProtocolApprovalsHandle {
  listAllowedProtocols(): Promise<string[]>;
  resetAllowedProtocols(): Promise<void>;
}

/**
 * Authorizes a custom external protocol on Mobile via the shared consent policy.
 */
export function authorizeMobileExternalProtocol(url: string): Promise<boolean> {
  return getMobileExternalProtocolRuntime().policy.authorize(url);
}

/**
 * Returns the platform's remembered-protocol management handle on Desktop and Mobile,
 * or `null` on plain browser web (where the browser owns external protocol approvals).
 */
export function getExternalProtocolApprovalsHandle(): ExternalProtocolApprovalsHandle | null {
  const opener = getDesktopHost()?.opener;
  if (opener?.listAllowedProtocols && opener?.resetAllowedProtocols) {
    return {
      listAllowedProtocols: opener.listAllowedProtocols,
      resetAllowedProtocols: opener.resetAllowedProtocols,
    };
  }
  if (isNative) {
    const policy = getMobileExternalProtocolRuntime().policy;
    return {
      listAllowedProtocols: () => policy.listAllowedProtocols(),
      resetAllowedProtocols: () => policy.resetAllowedProtocols(),
    };
  }
  return null;
}
