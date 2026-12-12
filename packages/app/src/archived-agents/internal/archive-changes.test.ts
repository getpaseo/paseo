import { afterEach, describe, expect, it } from "vitest";
import type { ConnectionState } from "@getpaseo/client";
import { queryClient } from "@/data/query-client";
import {
  archivedAgentsQueryKey,
  watchArchivedAgents,
  type ArchiveChangesClient,
} from "./archive-changes";

/** A host connection whose status the test moves by hand; it sends no agent updates. */
function createHostConnection(initial: ConnectionState["status"]) {
  const listeners = new Set<(status: ConnectionState) => void>();
  let status: ConnectionState = { status: initial } as ConnectionState;
  const client: ArchiveChangesClient = {
    on: () => () => {},
    subscribeConnectionStatus: (listener) => {
      listeners.add(listener);
      listener(status);
      return () => listeners.delete(listener);
    },
  };
  return {
    client,
    moveTo(next: ConnectionState["status"]) {
      status = { status: next } as ConnectionState;
      for (const listener of listeners) listener(status);
    },
  };
}

function cacheClosedArchive(serverId: string) {
  const queryKey = [...archivedAgentsQueryKey(serverId, "workspace-1"), 50, ""];
  queryClient.setQueryData(queryKey, { pages: [{ agents: [], nextCursor: null }], pageParams: [] });
  return () => queryClient.getQueryData(queryKey);
}

describe("watchArchivedAgents", () => {
  afterEach(() => queryClient.clear());

  it("drops a closed archive when the host comes back, since it missed what changed while away", () => {
    const host = createHostConnection("connected");
    const cached = cacheClosedArchive("host-1");
    const stop = watchArchivedAgents("host-1", host.client);

    host.moveTo("disconnected");
    expect(cached()).toBeDefined();
    host.moveTo("connecting");
    host.moveTo("connected");
    expect(cached()).toBeUndefined();
    stop();
  });

  it("keeps a closed archive warm when it starts watching an already connected host", () => {
    const host = createHostConnection("connected");
    const cached = cacheClosedArchive("host-1");
    const stop = watchArchivedAgents("host-1", host.client);

    expect(cached()).toBeDefined();
    stop();
  });
});
