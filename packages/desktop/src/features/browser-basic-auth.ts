import { randomUUID } from "node:crypto";
import type { AuthInfo, AuthenticationResponseDetails } from "electron";
import { parseBrowserPartition } from "./browser-partition.js";
import { extractOrigin } from "./session-permissions.js";

/**
 * Per-partition HTTP Basic Auth handling (AUTH-01/AUTH-02, issue #11196).
 *
 * Electron 44 has NO `login` event on `Session` (electron.d.ts: the
 * `login` overloads live on `App` and on `WebContents` only). The real
 * surface for a guest webview is
 * `webContents.on('login', (event, authenticationResponseDetails, authInfo, callback))`
 * (electron.d.ts:17929), installed per guest in `did-attach-webview`.
 * The listener must `event.preventDefault()` and then callback exactly
 * once. The owning pane (browserId + host window) is resolved from the
 * emitting WebContents itself via the resident webview registry in main
 * — never from `details.pid`. Each challenge mints an id binding the
 * callback, the browserId and the host window that may answer it.
 *
 * Credentials live only in the reply input and the single callback
 * invocation: nothing is persisted, logged, or included in any event
 * payload, snapshot, or error text. Cancel, timeout, unresolved pane and
 * proxy challenges all fail closed (`callback()` with no arguments).
 * A reply for an unknown/stale challenge or from a different host window
 * is dropped — credentials can never land on the wrong tab.
 */

/** Documented challenge timeout: 2 minutes, then fail-closed cancel. */
export const BASIC_AUTH_TIMEOUT_MS = 120_000;

const MAX_CHALLENGE_ID_LENGTH = 128;
const MAX_USERNAME_LENGTH = 512;
const MAX_PASSWORD_LENGTH = 1024;

export interface BrowserBasicAuthChallengePayload {
  challengeId: string;
  browserId: string;
  partition: string;
  origin: string;
  realm: string;
  firstAuthAttempt: boolean;
}

export type BrowserBasicAuthOutcome = "submitted" | "cancelled" | "timeout";

export interface BrowserBasicAuthOutcomePayload {
  challengeId: string;
  browserId: string;
  partition: string;
  origin: string;
  realm: string;
  outcome: BrowserBasicAuthOutcome;
}

export type BrowserBasicAuthReplyInput =
  | { challengeId: string; username: string; password: string }
  | { challengeId: string; cancelled: true };

export type BrowserBasicAuthCallback = (username?: string, password?: string) => void;

/** Structural subset of Electron's WebContents login surface (d.ts:17929). */
export interface BrowserBasicAuthWebContentsLike {
  readonly id: number;
  on(
    event: "login",
    listener: (
      event: { preventDefault: () => void },
      details: AuthenticationResponseDetails,
      authInfo: AuthInfo,
      callback: BrowserBasicAuthCallback,
    ) => void,
  ): unknown;
}

export interface BrowserBasicAuthResolvedBrowser {
  browserId: string;
  hostWebContentsId: number;
}

export interface BrowserBasicAuthHandlerDeps {
  /** Resolve the owning pane from the emitting WebContents; null -> fail-closed cancel. */
  resolveBinding(contents: BrowserBasicAuthWebContentsLike): BrowserBasicAuthResolvedBrowser | null;
  /** Push the challenge to the owning pane's host window. False -> no UI, cancel. */
  pushChallenge(hostWebContentsId: number, payload: BrowserBasicAuthChallengePayload): boolean;
  /** Tell the owning pane the outcome (cancel/timeout leave a visible error there). */
  notifyOutcome?: (hostWebContentsId: number, payload: BrowserBasicAuthOutcomePayload) => void;
  createChallengeId?: () => string;
  timeoutMs?: number;
  setTimer?: (fn: () => void, delayMs: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}

function hasOnlyKeys(record: Record<string, unknown>, allowed: readonly string[]): boolean {
  return Object.keys(record).every((key) => allowed.includes(key));
}

/**
 * Validates a renderer reply in main. Strict keys only; oversized or
 * malformed values are rejected before any challenge lookup.
 */
export function readBrowserBasicAuthReplyInput(input: unknown): BrowserBasicAuthReplyInput | null {
  if (
    !isPlainRecord(input) ||
    !hasOnlyKeys(input, ["challengeId", "username", "password", "cancelled"])
  ) {
    return null;
  }
  if (
    typeof input.challengeId !== "string" ||
    input.challengeId.trim().length === 0 ||
    input.challengeId.length > MAX_CHALLENGE_ID_LENGTH
  ) {
    return null;
  }
  const challengeId = input.challengeId;
  if (input.cancelled === true) {
    if (input.username !== undefined || input.password !== undefined) {
      return null;
    }
    return { challengeId, cancelled: true };
  }
  if (input.cancelled !== undefined) {
    return null;
  }
  if (
    typeof input.username !== "string" ||
    input.username.length === 0 ||
    input.username.length > MAX_USERNAME_LENGTH ||
    typeof input.password !== "string" ||
    input.password.length > MAX_PASSWORD_LENGTH
  ) {
    return null;
  }
  return { challengeId, username: input.username, password: input.password };
}

interface PendingChallenge {
  challengeId: string;
  browserId: string;
  hostWebContentsId: number;
  partition: string;
  origin: string;
  realm: string;
  firstAuthAttempt: boolean;
  callback: (username?: string, password?: string) => void;
  timer: unknown;
  settled: boolean;
}

export class BrowserBasicAuthHandler {
  private readonly pending = new Map<string, PendingChallenge>();
  private readonly timeoutMs: number;

  constructor(private readonly deps: BrowserBasicAuthHandlerDeps) {
    this.timeoutMs = deps.timeoutMs ?? BASIC_AUTH_TIMEOUT_MS;
  }

  handleLogin(
    event: { preventDefault: () => void },
    contents: BrowserBasicAuthWebContentsLike,
    details: AuthenticationResponseDetails,
    authInfo: AuthInfo,
    callback: (username?: string, password?: string) => void,
    partition: string,
  ): void {
    // Required by Electron: without preventDefault the default cancel
    // behavior wins and our callback is ignored.
    event.preventDefault();
    // Proxy challenges are not website Basic Auth: never prompt for them.
    if (authInfo.isProxy) {
      callback();
      return;
    }
    const resolved = this.deps.resolveBinding(contents);
    if (!resolved) {
      callback();
      return;
    }
    const origin =
      extractOrigin(details.url) ??
      `${authInfo.scheme}://${authInfo.host}${authInfo.port ? `:${authInfo.port}` : ""}`;
    const challenge: PendingChallenge = {
      challengeId: this.deps.createChallengeId?.() ?? randomUUID(),
      browserId: resolved.browserId,
      hostWebContentsId: resolved.hostWebContentsId,
      partition,
      origin,
      realm: authInfo.realm,
      firstAuthAttempt: details.firstAuthAttempt,
      callback,
      timer: null,
      settled: false,
    };
    const pushed = this.deps.pushChallenge(resolved.hostWebContentsId, {
      challengeId: challenge.challengeId,
      browserId: challenge.browserId,
      partition: challenge.partition,
      origin: challenge.origin,
      realm: challenge.realm,
      firstAuthAttempt: challenge.firstAuthAttempt,
    });
    if (!pushed) {
      callback();
      return;
    }
    this.pending.set(challenge.challengeId, challenge);
    const setTimer =
      this.deps.setTimer ??
      ((fn: () => void, delay: number) => {
        const handle = setTimeout(fn, delay);
        handle.unref?.();
        return handle;
      });
    challenge.timer = setTimer(() => {
      this.settle(challenge, "timeout");
    }, this.timeoutMs);
  }

  /**
   * Applies a validated-or-raw reply from a host window. Returns true only
   * when it settled the challenge. Raw unknown input is validated here so
   * the IPC boundary and direct callers share one gate. Credentials are
   * passed to the callback once and never retained on the challenge.
   */
  reply(rawInput: unknown, senderHostWebContentsId: number): boolean {
    const input = readBrowserBasicAuthReplyInput(rawInput);
    if (!input) {
      return false;
    }
    const challenge = this.pending.get(input.challengeId);
    if (!challenge || challenge.hostWebContentsId !== senderHostWebContentsId) {
      return false;
    }
    if ("cancelled" in input && input.cancelled) {
      return this.settle(challenge, "cancelled");
    }
    if (!("username" in input)) {
      return false;
    }
    return this.settle(challenge, "submitted", {
      username: input.username,
      password: input.password,
    });
  }

  listPendingChallenges(): Array<Omit<BrowserBasicAuthChallengePayload, never>> {
    return [...this.pending.values()].map((challenge) => ({
      challengeId: challenge.challengeId,
      browserId: challenge.browserId,
      partition: challenge.partition,
      origin: challenge.origin,
      realm: challenge.realm,
      firstAuthAttempt: challenge.firstAuthAttempt,
    }));
  }

  /** Test/debug snapshot. Deliberately credential-free by construction. */
  snapshotForTests(): { pending: BrowserBasicAuthChallengePayload[]; timeoutMs: number } {
    return { pending: this.listPendingChallenges(), timeoutMs: this.timeoutMs };
  }

  private settle(
    challenge: PendingChallenge,
    outcome: BrowserBasicAuthOutcome,
    credentials?: { username: string; password: string },
  ): boolean {
    if (challenge.settled || !this.pending.has(challenge.challengeId)) {
      return false;
    }
    challenge.settled = true;
    this.pending.delete(challenge.challengeId);
    const clearTimer =
      this.deps.clearTimer ??
      ((handle: unknown) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
    clearTimer(challenge.timer);
    this.deps.notifyOutcome?.(challenge.hostWebContentsId, {
      challengeId: challenge.challengeId,
      browserId: challenge.browserId,
      partition: challenge.partition,
      origin: challenge.origin,
      realm: challenge.realm,
      outcome,
    });
    if (credentials) {
      challenge.callback(credentials.username, credentials.password);
    } else {
      challenge.callback();
    }
    return true;
  }
}

const installedContents = new WeakSet<object>();

/**
 * Installs the `login` handler on one guest WebContents (the only
 * per-guest surface in Electron 44). Call from `did-attach-webview`
 * with the partition captured in `will-attach-webview`. Idempotent
 * per guest WebContents object.
 */
export function installBrowserBasicAuthOnWebContents(
  contents: BrowserBasicAuthWebContentsLike,
  handler: BrowserBasicAuthHandler,
  partition: string,
): void {
  if (parseBrowserPartition(partition) === null) {
    throw new Error(`Cannot install browser basic auth for non-Paseo partition: ${partition}`);
  }
  if (installedContents.has(contents)) {
    return;
  }
  installedContents.add(contents);
  contents.on("login", (event, details, authInfo, callback) => {
    handler.handleLogin(event, contents, details, authInfo, callback, partition);
  });
}
