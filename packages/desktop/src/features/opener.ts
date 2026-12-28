import type { BrowserWindow, HandlerDetails, WindowOpenHandlerResponse } from "electron";
import type { PaseoInternalLinkTarget } from "@getpaseo/protocol/internal-link";
import { classifyLink } from "@getpaseo/protocol/link-classification";
import type { ExternalProtocolPolicy } from "./external-protocol-policy.js";
import { extractOrigin } from "./session-permissions.js";

export interface ExternalUrlOwner {
  openExternal(url: string): Promise<void>;
  openInternal(
    target: PaseoInternalLinkTarget,
    options?: { parentWindow?: BrowserWindow | null },
  ): Promise<void>;
  policy: Pick<ExternalProtocolPolicy, "authorize">;
  trustedOrigin: string | null;
}

function isAboutBlankPopup(url: string): boolean {
  return url === "" || url.trim().toLowerCase() === "about:blank";
}

function isSameTrustedOrigin(url: string, trustedOrigin: string | null): boolean {
  if (trustedOrigin === null) {
    return false;
  }
  return extractOrigin(url) === trustedOrigin;
}

export function createExternalUrlOpener(owner: ExternalUrlOwner) {
  async function open(
    candidate: unknown,
    options?: { parentWindow?: BrowserWindow | null },
  ): Promise<boolean> {
    const classified = classifyLink(candidate);

    if (classified.kind === "internal") {
      await owner.openInternal(classified.target, options);
      return true;
    }

    if (classified.kind === "web") {
      await owner.openExternal(classified.url);
      return true;
    }

    if (classified.kind === "external-protocol") {
      const allowed = await owner.policy.authorize(classified.url, options);
      if (!allowed) {
        return false;
      }
      await owner.openExternal(classified.url);
      return true;
    }

    return false;
  }

  return {
    open,

    handleWindowOpen(
      { url, postBody }: HandlerDetails,
      onError: (error: unknown) => void,
      options?: { parentWindow?: BrowserWindow | null },
    ): WindowOpenHandlerResponse {
      if (isAboutBlankPopup(url)) {
        return { action: "allow" };
      }

      const classified = classifyLink(url);
      if (classified.kind === "web" && postBody) {
        return { action: "allow" };
      }

      if (classified.kind === "block") {
        return { action: "deny" };
      }

      void open(url, options).catch(onError);
      return { action: "deny" };
    },

    handleWillNavigate(
      event: { preventDefault(): void },
      url: string,
      onError: (error: unknown) => void,
      options?: { parentWindow?: BrowserWindow | null },
    ): void {
      if (isSameTrustedOrigin(url, owner.trustedOrigin)) {
        return;
      }
      event.preventDefault();
      void open(url, options).catch(onError);
    },
  };
}
