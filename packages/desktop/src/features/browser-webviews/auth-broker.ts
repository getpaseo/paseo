import { randomUUID } from "node:crypto";
import type { BrowserLoginCredentials, BrowserLoginRequest } from "./auth.js";

export const BROWSER_LOGIN_REQUEST_EVENT = "paseo:event:browser-login-request";
export const BROWSER_LOGIN_CANCELLED_EVENT = "paseo:event:browser-login-cancelled";
export const BROWSER_LOGIN_ANSWER_CHANNEL = "paseo:browser:answer-login";

interface LoginHostLike {
  readonly id: number;
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

interface PendingLogin {
  hostId: number;
  settle: (credentials: BrowserLoginCredentials | null) => void;
}

function readCredentials(value: unknown): BrowserLoginCredentials | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const { username, password } = value as Partial<BrowserLoginCredentials>;
  if (typeof username !== "string" || typeof password !== "string") {
    return null;
  }
  return { username, password };
}

/**
 * Asks the app window to show the sign-in dialog and waits for its answer.
 *
 * The dialog is app UI, so it matches the rest of Paseo. Main only forwards the request and
 * accepts an answer from the window that was asked.
 */
export class BrowserLoginBroker {
  private readonly pending = new Map<string, PendingLogin>();

  public prompt(input: {
    host: LoginHostLike;
    browserId: string;
    request: BrowserLoginRequest;
    signal: AbortSignal;
  }): Promise<BrowserLoginCredentials | null> {
    const { host, browserId, request, signal } = input;
    if (signal.aborted || host.isDestroyed()) {
      return Promise.resolve(null);
    }

    const requestId = randomUUID();
    return new Promise((resolve) => {
      const settle = (credentials: BrowserLoginCredentials | null): void => {
        if (!this.pending.delete(requestId)) {
          return;
        }
        signal.removeEventListener("abort", onAbort);
        resolve(credentials);
      };
      // The tab went away while the dialog was open, so tell the app to close it.
      const onAbort = (): void => {
        if (!host.isDestroyed()) {
          host.send(BROWSER_LOGIN_CANCELLED_EVENT, { requestId });
        }
        settle(null);
      };

      this.pending.set(requestId, { hostId: host.id, settle });
      signal.addEventListener("abort", onAbort);
      host.send(BROWSER_LOGIN_REQUEST_EVENT, {
        requestId,
        browserId,
        host: request.host,
        realm: request.realm,
        url: request.url,
      });
    });
  }

  /** Handles an answer from the app. `credentials: null` means the user cancelled. */
  public answer(input: { senderId: number; requestId: unknown; credentials: unknown }): void {
    if (typeof input.requestId !== "string") {
      return;
    }
    const entry = this.pending.get(input.requestId);
    // Only the window that was asked may answer, never a web page or another window.
    if (!entry || entry.hostId !== input.senderId) {
      return;
    }
    entry.settle(readCredentials(input.credentials));
  }
}

/**
 * A tab registers with the app a moment after it attaches, and a link that opens straight into
 * a protected page can ask for a login before that. Wait briefly for the registration so the
 * dialog still reaches the right tab.
 */
export async function waitForBrowserId(input: {
  getBrowserId: () => string | null;
  signal: AbortSignal;
  timeoutMs?: number;
  intervalMs?: number;
}): Promise<string | null> {
  const deadline = Date.now() + (input.timeoutMs ?? 3000);
  const intervalMs = input.intervalMs ?? 50;
  for (;;) {
    const browserId = input.getBrowserId();
    if (browserId) {
      return browserId;
    }
    if (input.signal.aborted || Date.now() >= deadline) {
      return null;
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
