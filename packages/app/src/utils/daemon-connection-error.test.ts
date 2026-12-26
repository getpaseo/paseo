import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client";
import { describe, expect, it } from "vitest";
import { isDaemonConnectionLostError } from "./daemon-connection-error";

describe("isDaemonConnectionLostError", () => {
  it("matches DaemonConnectionError with DAEMON_CONNECTION_LOST", () => {
    expect(
      isDaemonConnectionLostError(
        new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST"),
      ),
    ).toBe(true);
    expect(
      isDaemonConnectionLostError(
        new DaemonConnectionError("Connection lost", "DAEMON_CONNECTION_LOST", {
          outcome: "unknown",
        }),
      ),
    ).toBe(true);
  });

  it("rejects timeouts and non-connection errors", () => {
    expect(
      isDaemonConnectionLostError(new DaemonConnectionError("Timed out", "DAEMON_REQUEST_TIMEOUT")),
    ).toBe(false);
    expect(isDaemonConnectionLostError(new Error("Directory not found"))).toBe(false);
  });
});
