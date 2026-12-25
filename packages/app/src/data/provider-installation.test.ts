import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import {
  invalidateProviderInstallations,
  providerInstallationQueryKey,
  providerUpdatesQueryKey,
} from "@/data/provider-installation";

/** A host that answers each read when told to, so a settings change can overtake one. */
function watchedRead(queryClient: QueryClient, queryKey: QueryKey) {
  const answers: Array<(answer: string) => void> = [];
  const observer = new QueryObserver<string>(queryClient, {
    queryKey,
    queryFn: () => new Promise<string>((resolve) => answers.push(resolve)),
  });
  const close = observer.subscribe(() => {});
  return {
    answers,
    shown: () => observer.getCurrentResult().data,
    close,
  };
}

/** Lets the query client act on what it was just told. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe.each([
  ["installation", providerInstallationQueryKey],
  ["update check", providerUpdatesQueryKey],
])("invalidating a provider's %s", (_read, queryKey) => {
  it("asks again when the first answer is still on its way, and ignores that answer", async () => {
    const queryClient = new QueryClient();
    const read = watchedRead(queryClient, queryKey("server", "work"));

    invalidateProviderInstallations(queryClient, "server", ["work"]);
    await settled();
    read.answers[0]?.("read before the change");
    read.answers[1]?.("read after the change");
    await settled();

    expect(read.shown()).toBe("read after the change");
    read.close();
  });

  it("keeps the answer on screen until the new one arrives", async () => {
    const queryClient = new QueryClient();
    const read = watchedRead(queryClient, queryKey("server", "work"));
    read.answers[0]?.("read before the change");
    await settled();

    invalidateProviderInstallations(queryClient, "server", ["work"]);
    await settled();
    expect(read.shown()).toBe("read before the change");

    read.answers[1]?.("read after the change");
    await settled();
    expect(read.shown()).toBe("read after the change");
    read.close();
  });
});
