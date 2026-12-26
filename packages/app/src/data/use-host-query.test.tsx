/**
 * @vitest-environment jsdom
 */
import { act, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useHostQuery } from "./query";

/** A read of `serverId` that answers with how many times it has been asked. */
function useCountedRead(
  serverId: string | null,
  name: string,
  staleTimeMs: number | "untilInvalidated",
  asked: { count: number },
) {
  return useHostQuery({
    serverId,
    queryKey: ["counted", serverId, name],
    read: async () => {
      asked.count += 1;
      return asked.count;
    },
    dataShape: "value",
    staleTimeMs,
    retry: false,
  });
}

describe("useHostQuery", () => {
  it("reads again when the host returns only what has gone stale", async () => {
    const connection = await connectReconnectingHost({ serverId: "stale" });
    const atOnce = { count: 0 };
    const later = { count: 0 };
    const pushed = { count: 0 };
    const { result } = connection.render(() => ({
      atOnce: useCountedRead("stale", "at-once", 0, atOnce),
      later: useCountedRead("stale", "later", 60_000, later),
      pushed: useCountedRead("stale", "pushed", "untilInvalidated", pushed),
    }));
    await waitFor(() => expect(result.current.pushed.data).toBe(1));

    await connection.disconnect();
    await connection.reconnect();

    await waitFor(() => expect(result.current.atOnce.data).toBe(2));
    expect(later.count).toBe(1);
    expect(pushed.count).toBe(1);
  });

  it("keeps the last answer when a retry is pressed while the host is away", async () => {
    const connection = await connectReconnectingHost({ serverId: "retry" });
    const asked = { count: 0 };
    const { result } = connection.render(() => useCountedRead("retry", "retry", 0, asked));
    await waitFor(() => expect(result.current.data).toBe(1));
    await connection.disconnect();

    const retried = await act(() => result.current.refetch());

    expect(retried.isError).toBe(true);
    expect(retried.data).toBe(1);
    expect(asked.count).toBe(1);
  });

  it("asks nothing while there is no host", async () => {
    const connection = await connectReconnectingHost({ serverId: "none" });
    const asked = { count: 0 };
    const { result } = connection.render(() => useCountedRead(null, "none", 0, asked));

    expect(result.current.fetchStatus).toBe("idle");
    expect(asked.count).toBe(0);
  });
});
