import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  invalidateProviderInstallations,
  providerInstallationQueryKey,
  providerUpdatesQueryKey,
} from "@/data/provider-installation";

const WAIT = { timeout: 10_000 };

/** A screen reading from a host that answers each request only when told to. */
function watchedRead(queryClient: QueryClient, queryKey: QueryKey) {
  const requests: Array<(answer: string) => void> = [];
  const observer = new QueryObserver<string>(queryClient, {
    queryKey,
    queryFn: () => new Promise<string>((resolve) => requests.push(resolve)),
  });
  /** Every value the screen was given, in order. */
  const shown: Array<string | undefined> = [];
  const close = observer.subscribe((result) => shown.push(result.data));
  return {
    shown,
    current: () => observer.getCurrentResult().data,
    async waitForRequests(count: number) {
      await expect.poll(() => requests.length, WAIT).toBe(count);
    },
    /** Answers a request the host has received, numbered from one. */
    answer(request: number, value: string) {
      requests[request - 1](value);
    },
    close,
  };
}

describe.each([
  ["installation", providerInstallationQueryKey],
  ["update check", providerUpdatesQueryKey],
])("invalidating a provider's %s", (_read, queryKey) => {
  it("asks again when the first answer is still on its way, and never shows that answer", async () => {
    const queryClient = new QueryClient();
    const read = watchedRead(queryClient, queryKey("server", "work"));
    await read.waitForRequests(1);

    invalidateProviderInstallations(queryClient, "server", ["work"]);
    await read.waitForRequests(2);
    read.answer(1, "read before the change");
    read.answer(2, "read after the change");

    await expect.poll(read.current, WAIT).toBe("read after the change");
    expect(read.shown).not.toContain("read before the change");
    read.close();
  });

  it("keeps the answer on screen until the new one arrives", async () => {
    const queryClient = new QueryClient();
    const read = watchedRead(queryClient, queryKey("server", "work"));
    await read.waitForRequests(1);
    read.answer(1, "read before the change");
    await expect.poll(read.current, WAIT).toBe("read before the change");
    const answered = read.shown.length;

    invalidateProviderInstallations(queryClient, "server", ["work"]);
    await read.waitForRequests(2);
    expect(read.current()).toBe("read before the change");
    read.answer(2, "read after the change");

    await expect.poll(read.current, WAIT).toBe("read after the change");
    expect(read.shown.slice(answered)).not.toContain(undefined);
    read.close();
  });
});
