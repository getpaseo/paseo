type RequestHeaders = Record<string, string | string[]>;

export interface BrowserUserAgentSession {
  webRequest: {
    onBeforeSendHeaders(
      filter: { urls: string[] },
      listener: (
        details: { requestHeaders: Record<string, string> },
        callback: (response: { requestHeaders: RequestHeaders }) => void,
      ) => void,
    ): void;
  };
}

/**
 * Browser tabs drop the Paseo and Electron tokens from their user agent because some sites
 * block them. Google does the opposite: it rejects sign-in from Electron when the user agent
 * looks like plain Chrome. Send the original one to Google's sign-in host only.
 *
 * Electron keeps one listener per event, so calling this again on a session replaces it.
 */
export function installGoogleSignInUserAgent(
  targetSession: BrowserUserAgentSession,
  originalUserAgent: string,
): void {
  targetSession.webRequest.onBeforeSendHeaders(
    { urls: ["https://accounts.google.com/*"] },
    (details, callback) => {
      callback({
        requestHeaders: { ...details.requestHeaders, "User-Agent": originalUserAgent },
      });
    },
  );
}
