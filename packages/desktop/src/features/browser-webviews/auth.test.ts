import { describe, expect, it, vi } from "vitest";
import { createBrowserLoginHandler, type BrowserLoginCredentials } from "./auth";

const pageAuth = {
  isProxy: false,
  scheme: "basic",
  host: "httpbin.org",
  port: 443,
  realm: "Fake Realm",
};
const details = { url: "https://httpbin.org/basic-auth/user/pass" };

function setup(result: BrowserLoginCredentials | null) {
  const prompt = vi.fn().mockResolvedValue(result);
  const handler = createBrowserLoginHandler({ prompt, signal: new AbortController().signal });
  const event = { preventDefault: vi.fn() };
  return { prompt, handler, event };
}

describe("browser webview HTTP login", () => {
  it("answers the challenge with the typed credentials", async () => {
    const { prompt, handler, event } = setup({ username: "user", password: "pass" });
    const callback = vi.fn();

    handler(event, details, pageAuth, callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalled());

    expect(event.preventDefault).toHaveBeenCalled();
    expect(callback).toHaveBeenCalledWith("user", "pass");
    expect(prompt).toHaveBeenCalledWith(
      { host: "httpbin.org:443", realm: "Fake Realm", url: details.url },
      expect.any(AbortSignal),
    );
  });

  it("cancels the challenge when the user cancels", async () => {
    const { handler, event } = setup(null);
    const callback = vi.fn();

    handler(event, details, pageAuth, callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalled());

    expect(callback).toHaveBeenCalledWith();
  });

  it("cancels the challenge when the prompt fails, so the request does not hang", async () => {
    const prompt = vi.fn().mockRejectedValue(new Error("window failed"));
    const handler = createBrowserLoginHandler({ prompt, signal: new AbortController().signal });
    const callback = vi.fn();

    handler({ preventDefault: vi.fn() }, details, pageAuth, callback);
    await vi.waitFor(() => expect(callback).toHaveBeenCalled());

    expect(callback).toHaveBeenCalledWith();
  });

  it("leaves proxy logins alone", () => {
    const { prompt, handler, event } = setup({ username: "user", password: "pass" });
    const callback = vi.fn();

    handler(event, details, { ...pageAuth, isProxy: true }, callback);

    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(prompt).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });

  it("shows one prompt for simultaneous challenges from the same realm", async () => {
    const { prompt, handler } = setup({ username: "user", password: "pass" });
    const first = vi.fn();
    const second = vi.fn();

    handler({ preventDefault: vi.fn() }, details, pageAuth, first);
    handler({ preventDefault: vi.fn() }, details, pageAuth, second);
    await vi.waitFor(() => expect(second).toHaveBeenCalled());

    expect(prompt).toHaveBeenCalledTimes(1);
    expect(first).toHaveBeenCalledWith("user", "pass");
    expect(second).toHaveBeenCalledWith("user", "pass");
  });

  it("prompts again for a different realm and after the first prompt has finished", async () => {
    const { prompt, handler } = setup({ username: "user", password: "pass" });
    const first = vi.fn();
    const other = vi.fn();
    const later = vi.fn();

    handler({ preventDefault: vi.fn() }, details, pageAuth, first);
    handler({ preventDefault: vi.fn() }, details, { ...pageAuth, realm: "Admin" }, other);
    await vi.waitFor(() => expect(other).toHaveBeenCalled());
    handler({ preventDefault: vi.fn() }, details, pageAuth, later);
    await vi.waitFor(() => expect(later).toHaveBeenCalled());

    expect(prompt).toHaveBeenCalledTimes(3);
  });
});
