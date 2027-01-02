import { afterEach, describe, expect, it } from "vitest";
import { resolveLocalServiceHost } from "../local-service-connection.js";
import { listenOnIpv6LoopbackOnly, type LoopbackListener } from "./loopback-listener.js";

describe("listenOnIpv6LoopbackOnly", () => {
  const listeners: LoopbackListener[] = [];

  afterEach(async () => {
    await Promise.all(listeners.splice(0).map((listener) => listener.close()));
  });

  async function openTrackedListeners(count: number): Promise<LoopbackListener[]> {
    const results = await Promise.allSettled(
      Array.from({ length: count }, () => listenOnIpv6LoopbackOnly()),
    );
    const opened: LoopbackListener[] = [];
    let firstError: unknown;
    for (const result of results) {
      if (result.status === "fulfilled") {
        listeners.push(result.value);
        opened.push(result.value);
      } else if (firstError === undefined) {
        firstError = result.reason;
      }
    }
    if (firstError !== undefined) {
      throw firstError;
    }
    return opened;
  }

  it("binds ::1 below the ephemeral range so resolveLocalServiceHost picks ::1 under concurrency", async () => {
    const opened = await openTrackedListeners(10);

    for (const listener of opened) {
      expect(listener.port).toBeGreaterThanOrEqual(20_000);
      expect(listener.port).toBeLessThan(32_000);
      await expect(resolveLocalServiceHost(listener.port)).resolves.toBe("::1");
    }
  });

  it("closes the listener cleanly and allows idempotent repeat close calls", async () => {
    const listener = await listenOnIpv6LoopbackOnly();
    listeners.push(listener);

    await expect(resolveLocalServiceHost(listener.port)).resolves.toBe("::1");

    await listener.close();
    await expect(listener.close()).resolves.toBeUndefined();
    await expect(resolveLocalServiceHost(listener.port)).rejects.toThrow();
  });
});
