import { describe, expect, it, vi } from "vitest";
import {
  BROWSER_LOGIN_CANCELLED_EVENT,
  BROWSER_LOGIN_REQUEST_EVENT,
  BrowserLoginBroker,
  waitForBrowserId,
} from "./auth-broker";

const request = {
  host: "httpbin.org:443",
  realm: "Fake Realm",
  url: "https://httpbin.org/basic-auth/user/pass",
};

function createHost(id = 1) {
  return { id, isDestroyed: () => false, send: vi.fn() };
}

function sentRequestId(host: ReturnType<typeof createHost>): string {
  const call = host.send.mock.calls.find(([channel]) => channel === BROWSER_LOGIN_REQUEST_EVENT);
  const payload = call?.[1] as { requestId: string } | undefined;
  if (!payload) {
    throw new Error("No login request was sent");
  }
  return payload.requestId;
}

describe("BrowserLoginBroker", () => {
  it("sends the request to the app window and resolves with its answer", async () => {
    const broker = new BrowserLoginBroker();
    const host = createHost();
    const result = broker.prompt({
      host,
      browserId: "browser-1",
      request,
      signal: new AbortController().signal,
    });

    expect(host.send).toHaveBeenCalledWith(BROWSER_LOGIN_REQUEST_EVENT, {
      requestId: expect.any(String),
      browserId: "browser-1",
      ...request,
    });

    broker.answer({
      senderId: 1,
      requestId: sentRequestId(host),
      credentials: { username: "user", password: "pass" },
    });
    await expect(result).resolves.toEqual({ username: "user", password: "pass" });
  });

  it("resolves null when the user cancels", async () => {
    const broker = new BrowserLoginBroker();
    const host = createHost();
    const result = broker.prompt({
      host,
      browserId: "browser-1",
      request,
      signal: new AbortController().signal,
    });

    broker.answer({ senderId: 1, requestId: sentRequestId(host), credentials: null });
    await expect(result).resolves.toBeNull();
  });

  it("ignores answers from a different window or with malformed credentials", async () => {
    const broker = new BrowserLoginBroker();
    const host = createHost(1);
    const result = broker.prompt({
      host,
      browserId: "browser-1",
      request,
      signal: new AbortController().signal,
    });
    const requestId = sentRequestId(host);
    let settled = false;
    const tracked = result.then((value) => {
      settled = true;
      return value;
    });

    broker.answer({ senderId: 2, requestId, credentials: { username: "a", password: "b" } });
    broker.answer({ senderId: 1, requestId: 42, credentials: { username: "a", password: "b" } });
    await Promise.resolve();
    expect(settled).toBe(false);

    broker.answer({ senderId: 1, requestId, credentials: { username: "a" } });
    await expect(tracked).resolves.toBeNull();
  });

  it("closes the app dialog and resolves null when the tab goes away", async () => {
    const broker = new BrowserLoginBroker();
    const host = createHost();
    const abort = new AbortController();
    const result = broker.prompt({ host, browserId: "browser-1", request, signal: abort.signal });
    const requestId = sentRequestId(host);

    abort.abort();

    await expect(result).resolves.toBeNull();
    expect(host.send).toHaveBeenCalledWith(BROWSER_LOGIN_CANCELLED_EVENT, { requestId });
  });

  it("does not ask when the tab or window is already gone", async () => {
    const broker = new BrowserLoginBroker();
    const abort = new AbortController();
    abort.abort();
    const host = createHost();

    await expect(
      broker.prompt({ host, browserId: "browser-1", request, signal: abort.signal }),
    ).resolves.toBeNull();
    await expect(
      broker.prompt({
        host: { ...host, isDestroyed: () => true },
        browserId: "browser-1",
        request,
        signal: new AbortController().signal,
      }),
    ).resolves.toBeNull();
    expect(host.send).not.toHaveBeenCalled();
  });
});

describe("waitForBrowserId", () => {
  it("returns the id once the tab registers", async () => {
    let calls = 0;
    const id = await waitForBrowserId({
      getBrowserId: () => (++calls >= 3 ? "browser-1" : null),
      signal: new AbortController().signal,
      intervalMs: 1,
    });

    expect(id).toBe("browser-1");
  });

  it("gives up when the tab never registers", async () => {
    const id = await waitForBrowserId({
      getBrowserId: () => null,
      signal: new AbortController().signal,
      timeoutMs: 20,
      intervalMs: 5,
    });

    expect(id).toBeNull();
  });
});
