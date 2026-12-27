import { describe, expect, it } from "vitest";
import {
  BASIC_AUTH_TIMEOUT_MS,
  BrowserBasicAuthHandler,
  installBrowserBasicAuthOnWebContents,
  readBrowserBasicAuthReplyInput,
  type BrowserBasicAuthChallengePayload,
  type BrowserBasicAuthOutcomePayload,
} from "./browser-basic-auth.js";
import { PASEO_BROWSER_PROFILE_PARTITION } from "./browser-partition.js";

type Callback = (username?: string, password?: string) => void;
type LoginListener = (
  event: { preventDefault: () => void },
  details: {
    url: string;
    pid: number;
    isRequestForNavigation: boolean;
    firstAuthAttempt: boolean;
  },
  authInfo: { isProxy: boolean; scheme: string; host: string; port: number; realm: string },
  callback: Callback,
) => void;

/**
 * Fake mirroring the REAL Electron 44 WebContents surface:
 * `webContents.on('login', (event, authenticationResponseDetails, authInfo, callback))`
 * (electron.d.ts:17929). Session has NO login event in Electron 44.
 */
class FakeWebContents {
  private listeners: LoginListener[] = [];
  preventDefaultCalls = 0;

  constructor(readonly id: number) {}

  on(event: string, listener: LoginListener): void {
    if (event === "login") {
      this.listeners.push(listener);
    }
  }

  emitLogin(
    details: ConstructorParameters<LoginListener>[1],
    authInfo: ConstructorParameters<LoginListener>[2],
    callback: Callback,
  ): void {
    const event = {
      preventDefault: () => {
        this.preventDefaultCalls += 1;
      },
    };
    for (const listener of this.listeners) listener(event, details, authInfo, callback);
  }

  get listenerCount(): number {
    return this.listeners.length;
  }
}

interface FakeTimer {
  id: number;
  delay: number;
  fire: () => void;
}

function createHandler(
  overrides: { timeoutMs?: number; resolveNull?: boolean; pushOk?: boolean } = {},
) {
  const challenges: BrowserBasicAuthChallengePayload[] = [];
  const outcomes: BrowserBasicAuthOutcomePayload[] = [];
  const timers: FakeTimer[] = [];
  let nextTimerId = 1;
  let counter = 0;
  const guest = new FakeWebContents(1234);
  const handler = new BrowserBasicAuthHandler({
    resolveBinding: (contents) =>
      overrides.resolveNull || contents !== guest
        ? null
        : { browserId: "browser-a", hostWebContentsId: 42 },
    pushChallenge: (_hostId, payload) => {
      challenges.push(payload);
      return overrides.pushOk ?? true;
    },
    notifyOutcome: (_hostId, payload) => {
      outcomes.push(payload);
    },
    createChallengeId: () => `challenge-${++counter}`,
    timeoutMs: overrides.timeoutMs ?? BASIC_AUTH_TIMEOUT_MS,
    setTimer: (fn, delay) => {
      const timer: FakeTimer = { id: nextTimerId++, delay, fire: fn };
      timers.push(timer);
      return timer.id;
    },
    clearTimer: (id) => {
      const index = timers.findIndex((timer) => timer.id === id);
      if (index >= 0) timers.splice(index, 1);
    },
  });
  return { handler, challenges, outcomes, timers, guest };
}

function loginDetails(firstAuthAttempt = true) {
  return {
    url: "https://example.com/admin",
    pid: 9999,
    isRequestForNavigation: true,
    firstAuthAttempt,
  };
}

const AUTH_INFO = {
  isProxy: false,
  scheme: "basic",
  host: "example.com",
  port: 443,
  realm: "Members",
};

describe("browser basic auth handler (real WebContents login surface)", () => {
  it("pushes a scoped challenge to the owning pane and answers the callback exactly once", () => {
    const { handler, challenges, guest } = createHandler();
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const calls: Array<[string?, string?]> = [];
    guest.emitLogin(loginDetails(), AUTH_INFO, (u, p) => calls.push([u, p]));

    expect(guest.preventDefaultCalls).toBe(1);
    expect(challenges).toHaveLength(1);
    expect(challenges[0]).toMatchObject({
      challengeId: "challenge-1",
      browserId: "browser-a",
      partition: PASEO_BROWSER_PROFILE_PARTITION,
      origin: "https://example.com",
      realm: "Members",
      firstAuthAttempt: true,
    });
    expect(
      handler.reply({ challengeId: "challenge-1", username: "alice", password: "s3cret!" }, 42),
    ).toBe(true);
    expect(calls).toEqual([["alice", "s3cret!"]]);

    // Second reply for the same challenge is dropped: callback never fires twice.
    expect(
      handler.reply({ challengeId: "challenge-1", username: "mallory", password: "x" }, 42),
    ).toBe(false);
    expect(calls).toEqual([["alice", "s3cret!"]]);
  });

  it("never persists or logs submitted credentials (no-storage proof)", () => {
    const { handler, challenges, outcomes, guest } = createHandler();
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const password = "s3cret!-do-not-store";
    guest.emitLogin(loginDetails(), AUTH_INFO, () => undefined);
    handler.reply({ challengeId: "challenge-1", username: "alice", password }, 42);

    const serialized = JSON.stringify({
      challenges,
      outcomes,
      pending: handler.listPendingChallenges(),
      snapshot: handler.snapshotForTests(),
    });
    expect(serialized).not.toContain(password);
    expect(serialized).not.toContain("alice");
  });

  it("cancel fails closed and notifies a visible outcome without credentials", () => {
    const { handler, outcomes, guest } = createHandler();
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const calls: Array<[string?, string?]> = [];
    guest.emitLogin(loginDetails(), AUTH_INFO, (u, p) => calls.push([u, p]));

    expect(handler.reply({ challengeId: "challenge-1", cancelled: true }, 42)).toBe(true);
    expect(calls).toEqual([[undefined, undefined]]);
    expect(outcomes).toEqual([
      expect.objectContaining({ challengeId: "challenge-1", outcome: "cancelled" }),
    ]);
    expect(JSON.stringify(outcomes)).not.toContain("s3cret");
  });

  it("times out fail-closed after the documented timeout", () => {
    const { handler, outcomes, timers, guest } = createHandler({ timeoutMs: 120_000 });
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const calls: Array<[string?, string?]> = [];
    guest.emitLogin(loginDetails(), AUTH_INFO, (u, p) => calls.push([u, p]));

    expect(timers).toHaveLength(1);
    expect(timers[0]?.delay).toBe(120_000);
    timers[0]?.fire();
    expect(calls).toEqual([[undefined, undefined]]);
    expect(outcomes[0]).toMatchObject({ challengeId: "challenge-1", outcome: "timeout" });
    expect(
      handler.reply({ challengeId: "challenge-1", username: "alice", password: "late" }, 42),
    ).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it("drops replies from the wrong host window or for unknown challenges", () => {
    const { handler, guest } = createHandler();
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const calls: Array<[string?, string?]> = [];
    guest.emitLogin(loginDetails(), AUTH_INFO, (u, p) => calls.push([u, p]));

    expect(handler.reply({ challengeId: "nope", username: "a", password: "b" }, 42)).toBe(false);
    expect(handler.reply({ challengeId: "challenge-1", username: "a", password: "b" }, 999)).toBe(
      false,
    );
    expect(calls).toEqual([]);
    expect(handler.reply({ challengeId: "challenge-1", username: "a", password: "b" }, 42)).toBe(
      true,
    );
    expect(calls).toEqual([["a", "b"]]);
  });

  it("cancels immediately (after preventDefault) when the owning pane cannot be resolved from the WebContents", () => {
    const { handler, challenges, outcomes, guest } = createHandler({ resolveNull: true });
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const calls: Array<[string?, string?]> = [];
    guest.emitLogin(loginDetails(), AUTH_INFO, (u, p) => calls.push([u, p]));

    expect(guest.preventDefaultCalls).toBe(1);
    expect(calls).toEqual([[undefined, undefined]]);
    expect(challenges).toEqual([]);
    expect(outcomes).toEqual([]);
    expect(handler.listPendingChallenges()).toEqual([]);
  });

  it("cancels when the challenge push has no pane UI to receive it", () => {
    const { handler, guest } = createHandler({ pushOk: false });
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const calls: Array<[string?, string?]> = [];
    guest.emitLogin(loginDetails(), AUTH_INFO, (u, p) => calls.push([u, p]));

    expect(calls).toEqual([[undefined, undefined]]);
    expect(handler.listPendingChallenges()).toEqual([]);
  });

  it("does not prompt for proxy authentication challenges (but still preventDefault + cancel)", () => {
    const { handler, challenges, guest } = createHandler();
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    const calls: Array<[string?, string?]> = [];
    guest.emitLogin(
      { url: "https://example.com/", pid: 1, isRequestForNavigation: true, firstAuthAttempt: true },
      { isProxy: true, scheme: "basic", host: "proxy.local", port: 8080, realm: "proxy" },
      (u, p) => calls.push([u, p]),
    );

    expect(guest.preventDefaultCalls).toBe(1);
    expect(calls).toEqual([[undefined, undefined]]);
    expect(challenges).toEqual([]);
  });

  it("marks re-challenges (wrong credentials) with firstAuthAttempt=false so the pane can show retry state", () => {
    const { handler, challenges, guest } = createHandler();
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    guest.emitLogin(loginDetails(false), AUTH_INFO, () => undefined);

    expect(challenges[0]?.firstAuthAttempt).toBe(false);
  });

  it("binds challenges to the emitting WebContents, never to pid", () => {
    const { handler, challenges, guest } = createHandler();
    const otherGuest = new FakeWebContents(777);
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    installBrowserBasicAuthOnWebContents(
      otherGuest as never,
      handler,
      PASEO_BROWSER_PROFILE_PARTITION,
    );
    // Same pid on a different guest must NOT resolve to the first guest's pane.
    const calls: Array<[string?, string?]> = [];
    otherGuest.emitLogin(loginDetails(), AUTH_INFO, (u, p) => calls.push([u, p]));

    expect(otherGuest.preventDefaultCalls).toBe(1);
    expect(calls).toEqual([[undefined, undefined]]);
    expect(challenges).toEqual([]);
  });

  it("installs once per guest WebContents and rejects non-Paseo partitions", () => {
    const { handler, guest } = createHandler();
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    installBrowserBasicAuthOnWebContents(guest as never, handler, PASEO_BROWSER_PROFILE_PARTITION);
    expect(guest.listenerCount).toBe(1);
    expect(() =>
      installBrowserBasicAuthOnWebContents(guest as never, handler, "persist:evil"),
    ).toThrow();
  });

  it("validates reply input strictly in main (unknown keys, oversized values rejected)", () => {
    expect(
      readBrowserBasicAuthReplyInput({ challengeId: "c1", username: "a", password: "b" }),
    ).toEqual({
      challengeId: "c1",
      username: "a",
      password: "b",
    });
    expect(readBrowserBasicAuthReplyInput({ challengeId: "c1", cancelled: true })).toEqual({
      challengeId: "c1",
      cancelled: true,
    });
    expect(
      readBrowserBasicAuthReplyInput({ challengeId: "c1", username: "a", extra: 1 }),
    ).toBeNull();
    expect(readBrowserBasicAuthReplyInput({ challengeId: "", username: "a" })).toBeNull();
    expect(readBrowserBasicAuthReplyInput({ challengeId: "c1" })).toBeNull();
    expect(
      readBrowserBasicAuthReplyInput({ challengeId: "c1", password: "x".repeat(2048) }),
    ).toBeNull();
    expect(readBrowserBasicAuthReplyInput(null)).toBeNull();
  });
});
