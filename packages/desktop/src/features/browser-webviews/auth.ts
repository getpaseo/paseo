import type { AuthInfo, AuthenticationResponseDetails } from "electron";

export interface BrowserLoginCredentials {
  username: string;
  password: string;
}

export interface BrowserLoginRequest {
  // Where the login is asked for, e.g. "httpbin.org:443".
  host: string;
  // The site's own name for the protected area. Can be empty.
  realm: string;
  // Full URL of the request that got the 401, so the prompt can show where it came from.
  url: string;
}

// Resolves with the typed credentials, or null when the user cancels.
export type PromptForBrowserLogin = (
  request: BrowserLoginRequest,
  signal: AbortSignal,
) => Promise<BrowserLoginCredentials | null>;

interface LoginEventLike {
  preventDefault(): void;
}

type LoginResponder = (username?: string, password?: string) => void;

/**
 * Builds the `login` listener for one embedded browser tab.
 *
 * Electron cancels any HTTP auth challenge silently unless something handles `login`,
 * which is why Basic auth pages just fail to load. This asks the user instead.
 */
export function createBrowserLoginHandler(input: {
  prompt: PromptForBrowserLogin;
  signal: AbortSignal;
}) {
  // A page often fires several 401s at once (document plus subresources). They share one prompt.
  const pendingPrompts = new Map<string, Promise<BrowserLoginCredentials | null>>();

  return function handleBrowserLogin(
    event: LoginEventLike,
    details: Pick<AuthenticationResponseDetails, "url">,
    authInfo: Pick<AuthInfo, "isProxy" | "host" | "port" | "realm" | "scheme">,
    respond: LoginResponder,
  ): void {
    // Proxy logins are not a page login. Leave them to the default (cancel).
    if (authInfo.isProxy) {
      return;
    }
    event.preventDefault();

    const host = `${authInfo.host}:${authInfo.port}`;
    const key = JSON.stringify([authInfo.scheme, host, authInfo.realm]);
    let pending = pendingPrompts.get(key);
    if (!pending) {
      pending = input
        .prompt({ host, realm: authInfo.realm, url: details.url }, input.signal)
        // A failed prompt must still answer Electron, or the request hangs forever.
        .catch(() => null)
        .finally(() => {
          pendingPrompts.delete(key);
        });
      pendingPrompts.set(key, pending);
    }

    const answer = async (): Promise<void> => {
      const credentials = await pending;
      if (credentials) {
        respond(credentials.username, credentials.password);
      } else {
        // No arguments means cancel: the page shows the server's own 401 response.
        respond();
      }
    };
    void answer();
  };
}
