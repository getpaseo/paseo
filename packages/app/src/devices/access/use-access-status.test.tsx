/**
 * @vitest-environment jsdom
 */
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useAccessStatus } from "./use-access-status";

type AccessStatus = Awaited<ReturnType<DaemonClient["getAccessStatus"]>>;

function accessStatus(mode: AccessStatus["policy"]["mode"]): AccessStatus {
  return {
    requestId: "access",
    policy: { mode, relayRequiresAuth: false, updatedAt: "2026-12-01T00:00:00.000Z" },
    currentAccount: {
      id: "owner",
      service: false,
      label: "Owner",
      avatarRevision: null,
      permissions: [],
    },
  };
}

describe("useAccessStatus", () => {
  it("keeps the host's answer while it is away and reads it again when it returns", async () => {
    const host = { mode: "open" as AccessStatus["policy"]["mode"] };
    const connection = await connectReconnectingHost({
      serverId: "access-status",
      answers: { getAccessStatus: async () => accessStatus(host.mode) },
    });
    const { result, renders } = connection.render(() => useAccessStatus("access-status", true));
    await waitFor(() => expect(result.current.data?.policy.mode).toBe("open"));
    const rendersBeforeDisconnect = renders.length;

    await connection.disconnect();
    expect(result.current.data?.policy.mode).toBe("open");

    host.mode = "protected";
    await connection.reconnect();
    await waitFor(() => expect(result.current.data?.policy.mode).toBe("protected"));

    for (const render of renders.slice(rendersBeforeDisconnect)) {
      expect(render.data).toBeDefined();
    }
  });

  it("marks cached status as not from the current connection while offline or refreshing after reconnect, and surfaces reconnect failures", async () => {
    let answer: (() => void) | null = null;
    let shouldFail = false;
    const host = { mode: "open" as AccessStatus["policy"]["mode"] };
    const connection = await connectReconnectingHost({
      serverId: "access-status-freshness",
      answers: {
        getAccessStatus: async () => {
          if (answer !== null) {
            await new Promise<void>((resolve) => {
              const release = resolve;
              answer = release;
            });
          }
          if (shouldFail) throw new Error("access status failed");
          return accessStatus(host.mode);
        },
      },
    });
    const { result } = connection.render(() => useAccessStatus("access-status-freshness", true));
    await waitFor(() => expect(result.current.isCurrentConnection).toBe(true));
    expect(result.current.currentConnectionError).toBeNull();

    await connection.disconnect();
    expect(result.current.data?.policy.mode).toBe("open");
    expect(result.current.isCurrentConnection).toBe(false);

    // Hold the reconnect answer so data is still from the previous connection.
    host.mode = "protected";
    answer = () => {};
    await connection.reconnect();
    expect(result.current.data?.policy.mode).toBe("open");
    expect(result.current.isCurrentConnection).toBe(false);

    // Fail the reconnect answer: stale data remains cached, isCurrentConnection stays false,
    // and currentConnectionError exposes the failure.
    shouldFail = true;
    const failCurrent = () => {
      const release = answer;
      answer = null;
      release?.();
    };
    failCurrent();
    await waitFor(
      () =>
        expect((result.current.currentConnectionError as Error | null)?.message).toBe(
          "access status failed",
        ),
      { timeout: 3_000 },
    );
    expect(result.current.isCurrentConnection).toBe(false);
  });
});
