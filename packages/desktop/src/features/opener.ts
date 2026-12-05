import type { BrowserWindow, HandlerDetails, WindowOpenHandlerResponse } from "electron";
import type { ExternalProtocolPolicy } from "./external-protocol-policy.js";

interface ExternalUrlOwner {
  open(url: string): Promise<void>;
  policy: Pick<ExternalProtocolPolicy, "classify" | "authorize">;
}

function isAboutBlankPopup(url: string): boolean {
  return url === "" || url.trim().toLowerCase() === "about:blank";
}

export function createExternalUrlOpener(owner: ExternalUrlOwner) {
  return {
    async open(candidate: unknown): Promise<void> {
      const classified = owner.policy.classify(candidate);
      if (classified.kind !== "allow") {
        throw new Error("Only HTTP(S) URLs can open externally.");
      }
      return owner.open(classified.url);
    },

    handleWindowOpen(
      { url, postBody }: HandlerDetails,
      onError: (error: unknown) => void,
      options?: { parentWindow?: BrowserWindow | null },
    ): WindowOpenHandlerResponse {
      if (isAboutBlankPopup(url)) {
        return { action: "allow" };
      }

      const classified = owner.policy.classify(url);
      if (classified.kind === "allow") {
        if (postBody) {
          return { action: "allow" };
        }
        void owner.open(classified.url).catch(onError);
        return { action: "deny" };
      }

      if (classified.kind === "prompt") {
        void owner.policy
          .authorize(classified.url, { parentWindow: options?.parentWindow ?? null })
          .then((allowed) => (allowed ? owner.open(classified.url) : undefined))
          .catch(onError);
        return { action: "deny" };
      }

      return { action: "deny" };
    },
  };
}
