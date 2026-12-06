import { describe, expect, it } from "vitest";
import type { AgentMessagesSearchPayload } from "@getpaseo/client/internal/daemon-client";
import {
  classifyMessageSearchHosts,
  hitsForQuery,
  searchMessagesOnHosts,
  type MessageSearchHit,
  type MessageSearchHost,
} from "./message-search";

function hit(agentId: string, minute: number) {
  return {
    agentId,
    agentTitle: agentId,
    provider: "claude",
    workspaceId: null,
    projectName: null,
    archived: false,
    epoch: "epoch",
    seq: minute,
    role: "user" as const,
    timestamp: new Date(Date.UTC(2026, 11, 1, 12, minute)).toISOString(),
    preview: `deploy ${agentId}`,
    matches: [{ start: 0, length: 6 }],
  };
}

function host(
  serverId: string,
  answer: AgentMessagesSearchPayload | Error,
  queries: string[] = [],
): MessageSearchHost {
  return {
    serverId,
    serverLabel: `${serverId} label`,
    client: {
      async searchAgentMessages({ query }) {
        queries.push(query);
        if (answer instanceof Error) throw answer;
        return answer;
      },
    },
  };
}

function payload(
  results: ReturnType<typeof hit>[],
  limited = false,
  indexing = 0,
): AgentMessagesSearchPayload {
  return { requestId: "request", results, limited, indexing, unavailable: 0, error: null };
}

describe("searchMessagesOnHosts", () => {
  it("merges every host's messages newest first and keeps the newest up to the limit", async () => {
    const queries: string[] = [];
    const batch = await searchMessagesOnHosts({
      hosts: [
        host("laptop", payload([hit("a", 30), hit("b", 10)], false, 2), queries),
        host("server", payload([hit("c", 20), hit("d", 5)], false, 3), queries),
      ],
      query: "deploy",
      limit: 3,
    });
    expect(queries).toEqual(["deploy", "deploy"]);
    expect(batch.hits.map((found) => [found.serverId, found.agentId, found.query])).toEqual([
      ["laptop", "a", "deploy"],
      ["server", "c", "deploy"],
      ["laptop", "b", "deploy"],
    ]);
    expect(batch.limited).toBe(true);
    expect(batch.failedHosts).toEqual([]);
    // Sessions still being indexed are reported, never folded into "no matches".
    expect(batch.indexing).toBe(5);
  });

  it("names a host that failed while others answered, and fails when every host does", async () => {
    const batch = await searchMessagesOnHosts({
      hosts: [host("laptop", payload([hit("a", 1)], true)), host("server", new Error("offline"))],
      query: "deploy",
    });
    expect(batch.hits.map((found) => found.agentId)).toEqual(["a"]);
    expect(batch.limited).toBe(true);
    expect(batch.failedHosts).toEqual(["server label"]);

    await expect(
      searchMessagesOnHosts({ hosts: [host("server", new Error("offline"))], query: "deploy" }),
    ).rejects.toThrow("offline");
  });
});

describe("hitsForQuery", () => {
  function shown(preview: string, query: string): MessageSearchHit {
    return { ...hit("a", 1), preview, matches: [], serverId: "s", serverLabel: "S", query };
  }

  it("keeps an earlier query's rows only where the current query is visible in them", () => {
    const hits = [shown("deploy the billing worker", "deplo"), shown("deploy nothing", "deplo")];
    expect(hitsForQuery(hits, "deploy the")).toEqual([
      { ...hits[0], query: "deploy the", matches: [{ start: 0, length: 10 }] },
    ]);
    // The current query's own rows keep the host's marks.
    const current = shown("deploy nothing", "deploy");
    expect(hitsForQuery([current], "deploy")).toEqual([current]);
  });
});

describe("classifyMessageSearchHosts", () => {
  function state(
    serverId: string,
    connection: "idle" | "connecting" | "online" | "offline" | "error",
    support: "supported" | "unsupported" | "unknown",
  ) {
    return { serverId, serverLabel: `${serverId} label`, connection, support };
  }

  it("waits on a host that is connecting or has not reported its features yet", () => {
    expect(
      classifyMessageSearchHosts([
        state("reconnecting", "connecting", "supported"),
        state("starting", "idle", "unknown"),
        state("handshaking", "online", "unknown"),
      ]),
    ).toEqual({
      searchable: [],
      pending: ["reconnecting", "starting", "handshaking"],
      unsupported: [],
      unreachable: [],
    });
  });

  it("searches supported online hosts and names old and offline ones by label", () => {
    expect(
      classifyMessageSearchHosts([
        state("laptop", "online", "supported"),
        state("old", "online", "unsupported"),
        state("away", "offline", "supported"),
        state("broken", "error", "unknown"),
      ]),
    ).toEqual({
      searchable: ["laptop"],
      pending: [],
      unsupported: ["old label"],
      unreachable: ["away label", "broken label"],
    });
  });
});
