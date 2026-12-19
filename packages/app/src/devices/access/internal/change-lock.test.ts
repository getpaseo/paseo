import { describe, expect, it } from "vitest";
import { createChangeLock, turnOnProtection } from "./change-lock";

function deferred() {
  let resolve: () => void = () => {};
  let reject: (cause: unknown) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("turnOnProtection", () => {
  it("tells a second request the first is still running, then finishes the first", async () => {
    const exclusive = createChangeLock();
    const first = deferred();
    const running = turnOnProtection(exclusive, () => first.promise);
    expect(await turnOnProtection(exclusive, async () => {})).toEqual({ status: "busy" });
    first.resolve();
    expect(await running).toEqual({ status: "done" });
  });

  it("does not send the request of a busy caller", async () => {
    const exclusive = createChangeLock();
    const first = deferred();
    const running = turnOnProtection(exclusive, () => first.promise);
    let sent = false;
    await turnOnProtection(exclusive, async () => {
      sent = true;
    });
    first.resolve();
    await running;
    expect(sent).toBe(false);
  });

  it("reports the host's message when the request fails and accepts a retry", async () => {
    const exclusive = createChangeLock();
    const failed = await turnOnProtection(exclusive, async () => {
      throw new Error("Only owners can do that.");
    });
    expect(failed).toEqual({ status: "failed", message: "Only owners can do that." });
    expect(await turnOnProtection(exclusive, async () => {})).toEqual({ status: "done" });
  });

  it("lets the next change run after one that ends early, such as a declined confirmation", async () => {
    const exclusive = createChangeLock();
    expect(await exclusive(async () => undefined)).toEqual({ status: "done", value: undefined });
    expect(await turnOnProtection(exclusive, async () => {})).toEqual({ status: "done" });
  });
});
