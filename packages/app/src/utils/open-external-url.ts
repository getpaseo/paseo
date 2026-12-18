import * as Linking from "expo-linking";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import { isWeb } from "@/constants/platform";
import { getDesktopHost } from "@/desktop/host";
import { authorizeMobileExternalProtocol } from "@/external-protocol";
import { openInternalLink } from "@/navigation/open-internal-link";

export interface LinkOpenerDeps {
  isWeb: boolean;
  getDesktopOpenUrl: () => ((url: string) => Promise<void>) | undefined;
  openBrowserWindow: (url: string) => void;
  openNativeUrl: (url: string) => Promise<unknown>;
  authorizeMobileExternalProtocol: (url: string) => Promise<boolean>;
  openInternalLink: (target: PaseoInternalLinkTarget) => void;
}

const DEFAULT_DEPS: LinkOpenerDeps = {
  isWeb,
  getDesktopOpenUrl: () => getDesktopHost()?.opener?.openUrl,
  openBrowserWindow: (url) => {
    window.open(url, "_blank", "noopener,noreferrer");
  },
  openNativeUrl: (url) => Linking.openURL(url),
  authorizeMobileExternalProtocol,
  openInternalLink,
};

export function createLinkOpener(deps: LinkOpenerDeps): (url: string) => Promise<void> {
  return async function openLink(url: string): Promise<void> {
    const classified = classifyLink(url);
    if (classified.kind === "block") {
      return;
    }

    if (classified.kind === "internal") {
      if (classified.target.kind === "workspace-path") {
        await deps.getDesktopOpenUrl()?.(classified.url);
      } else {
        deps.openInternalLink(classified.target);
      }
      return;
    }

    if (deps.isWeb) {
      const opener = deps.getDesktopOpenUrl();
      if (typeof opener === "function") {
        await opener(classified.url);
        return;
      }

      deps.openBrowserWindow(classified.url);
      return;
    }

    if (classified.kind === "external-protocol") {
      const allowed = await deps.authorizeMobileExternalProtocol(classified.url);
      if (!allowed) {
        return;
      }
    }

    await deps.openNativeUrl(classified.url);
  };
}

export const openExternalUrl = createLinkOpener(DEFAULT_DEPS);
