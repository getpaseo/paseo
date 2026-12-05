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

const MOBILE_APPROVALS_HANDLE: ExternalProtocolApprovalsHandle = {
  listAllowedProtocols: () => getMobileExternalProtocolRuntime().policy.listAllowedProtocols(),
  resetAllowedProtocols: () => getMobileExternalProtocolRuntime().policy.resetAllowedProtocols(),
};

/**
 * Returns the mobile remembered-protocol management handle with stable method references.
 */
export function getMobileExternalProtocolApprovalsHandle(): ExternalProtocolApprovalsHandle {
  return MOBILE_APPROVALS_HANDLE;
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
    return MOBILE_APPROVALS_HANDLE;
  }
  return null;
}
