import { describe, expect, it } from "vitest";
import {
  type BrowserUserAgentSession,
  installGoogleSignInUserAgent,
} from "./browser-user-agent.js";

const ORIGINAL =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Paseo/0.23.1 Chrome/152.0.0.0 Electron/44.12.2 Safari/537.36";
const CLEANED =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/152.0.0.0 Safari/537.36";

type HeadersListener = Parameters<BrowserUserAgentSession["webRequest"]["onBeforeSendHeaders"]>[1];

/** Keeps one listener per event and matches `https://host/*` filters, like Electron. */
function createFakeSession() {
  let installed: { urls: string[]; listener: HeadersListener } | null = null;
  const session: BrowserUserAgentSession = {
    webRequest: {
      onBeforeSendHeaders(filter, listener) {
        installed = { urls: filter.urls, listener };
      },
    },
  };
  return {
    session,
    send(url: string): Record<string, string | string[]> {
      const requestHeaders = { "User-Agent": CLEANED, Accept: "text/html" };
      let sent: Record<string, string | string[]> = requestHeaders;
      if (installed?.urls.some((pattern) => url.startsWith(pattern.replace(/\*$/, "")))) {
        installed.listener({ requestHeaders }, (response) => {
          sent = response.requestHeaders;
        });
      }
      return sent;
    },
  };
}

describe("installGoogleSignInUserAgent", () => {
  it("sends the original user agent to Google sign-in and keeps the other headers", () => {
    const fake = createFakeSession();

    installGoogleSignInUserAgent(fake.session, ORIGINAL);

    expect(fake.send("https://accounts.google.com/v3/signin/identifier?hl=en")).toEqual({
      "User-Agent": ORIGINAL,
      Accept: "text/html",
    });
  });

  it.each([
    "https://example.com/",
    "https://www.google.com/",
    "https://accounts.google.com.example.com/",
    "https://example.com/?continue=https://accounts.google.com/",
  ])("keeps the cleaned user agent for %s", (url) => {
    const fake = createFakeSession();

    installGoogleSignInUserAgent(fake.session, ORIGINAL);

    expect(fake.send(url)).toEqual({ "User-Agent": CLEANED, Accept: "text/html" });
  });
});
