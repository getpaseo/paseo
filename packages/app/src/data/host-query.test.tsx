/**
 * @vitest-environment jsdom
 */
import { act, waitFor } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { useHostQuery } from "./host-query";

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

function scheduleAnswer(requestId: string) {
  return { requestId, schedules: [], error: null };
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

  it("asks the client that replaced the old one, keeping the last answer until it replies", async () => {
    const connection = await connectReconnectingHost({
      serverId: "replaced",
      answers: { scheduleList: async () => scheduleAnswer("old-client") },
    });
    const { result } = connection.render(() =>
      useHostQuery({
        serverId: "replaced",
        queryKey: ["answered-by", "replaced"],
        read: async (client) => (await client.scheduleList()).requestId,
        dataShape: "value",
        staleTimeMs: 0,
      }),
    );
    await waitFor(() => expect(result.current.data).toBe("old-client"));
    await connection.disconnect();

    let reply = () => {};
    let asked = false;
    await connection.replaceClient({
      scheduleList: () =>
        new Promise((resolve) => {
          asked = true;
          reply = () => resolve(scheduleAnswer("new-client"));
        }),
    });
    await waitFor(() => expect(asked).toBe(true));
    expect(result.current.data).toBe("old-client");
    act(() => reply());

    await waitFor(() => expect(result.current.data).toBe("new-client"));
  });

  it("keeps a list on screen for the next page of a host, never for another host", async () => {
    const connection = await connectReconnectingHost({ serverId: "paged" });
    let shown = { serverId: "paged", page: 1 };
    const view = connection.render(() =>
      useHostQuery({
        serverId: shown.serverId,
        queryKey: ["rows", shown.serverId, shown.page],
        // Only the first page ever answers.
        read: () =>
          shown.page === 1 ? Promise.resolve(["first"]) : new Promise<string[]>(() => {}),
        dataShape: "list",
        staleTimeMs: 60_000,
      }),
    );
    await waitFor(() => expect(view.result.current.data).toEqual(["first"]));

    shown = { serverId: "paged", page: 2 };
    view.rerender();
    expect(view.result.current.data).toEqual(["first"]);

    shown = { serverId: "another-host", page: 1 };
    view.rerender();
    expect(view.result.current.data).toBeUndefined();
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
