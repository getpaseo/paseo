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
});
