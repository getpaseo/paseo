import type { WindowOpenHandlerResponse, HandlerDetails } from "electron";

interface ExternalUrlOwner {
  open(url: string): Promise<void>;
}

const EXTERNAL_PROTOCOLS = new Set(["http:", "https:"]);

const asExternalUrl = (input: unknown): URL | undefined => {
  if (typeof input !== "string" || !URL.canParse(input)) return undefined;
  const candidate = new URL(input);
  return EXTERNAL_PROTOCOLS.has(candidate.protocol) ? candidate : undefined;
};

export function createExternalUrlOpener(owner: ExternalUrlOwner) {
  return {
    async open(candidate: unknown): Promise<void> {
      const url = asExternalUrl(candidate);
      if (url === undefined) {
        throw new Error("Only HTTP(S) URLs can open externally.");
      }
      return owner.open(url.href);
    },

    handleWindowOpen(
      { url, postBody }: HandlerDetails,
      onError: (error: unknown) => void,
    ): WindowOpenHandlerResponse {
      const externalUrl = asExternalUrl(url);
      if (!externalUrl || postBody) {
        return { action: "allow" };
      }
      void owner.open(externalUrl.href).catch(onError);
      return { action: "deny" };
    },
  };
}
