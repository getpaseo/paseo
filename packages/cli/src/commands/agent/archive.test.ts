import { describe, expect, it } from "vitest";
import { DaemonRpcError } from "@getpaseo/client/internal/daemon-client-core";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { archiveAgent, type AgentArchiveClient } from "./archive.js";
import { reloadAgent, type AgentReloadClient } from "./reload.js";
import { detachAgent, type AgentDetachClient } from "./detach.js";

function makeAgent(
  id: string,
  overrides: Partial<AgentSnapshotPayload> = {},
): AgentSnapshotPayload {
  return {
    id,
    title: null,
    status: "closed",
    archivedAt: null,
    ...overrides,
  } as AgentSnapshotPayload;
}

class FakeAgentClient implements AgentArchiveClient, AgentReloadClient, AgentDetachClient {
  readonly archived: string[] = [];
  readonly archiveOptions: Array<{ refuseIfRunning?: boolean } | undefined> = [];
  readonly refreshed: string[] = [];
  readonly detached: string[] = [];
  readonly fetchAgentCalls: string[] = [];
  fetchAgentsCallCount = 0;
  fetchAgentError: Error | null = null;
  archiveError: unknown = null;
  ambiguousPrefix?: string;
  closed = false;

  constructor(
    private readonly listed: AgentSnapshotPayload[],
    private readonly stored: AgentSnapshotPayload[] = listed,
  ) {}

  async fetchAgents() {
    this.fetchAgentsCallCount += 1;
    return { entries: this.listed.map((agent) => ({ agent })), pageInfo: { nextCursor: null } };
  }

  async fetchAgent({ agentId }: { agentId: string }) {
    this.fetchAgentCalls.push(agentId);
    if (this.fetchAgentError) throw this.fetchAgentError;
    if (agentId === this.ambiguousPrefix) throw new Error("Ambiguous agent prefix");
    const found =
      this.stored.find((e) => e.id === agentId) ??
      this.stored.find((e) => e.id.startsWith(agentId)) ??
      this.stored.find((e) => e.title === agentId);
    return found ? { agent: found } : null;
  }

  async archiveAgent(agentId: string, options?: { refuseIfRunning?: boolean }) {
    this.archiveOptions.push(options);
    this.archived.push(agentId);
    if (this.archiveError) throw this.archiveError;
    return { archivedAt: "2026-11-15T00:00:00.000Z" };
  }

  async refreshAgent(agentId: string) {
    this.refreshed.push(agentId);
    return { agentId, timelineSize: 3 };
  }

  async detachAgent(agentId: string) {
    this.detached.push(agentId);
  }

  async close() {
    this.closed = true;
  }
}

describe("unlisted agent resolution", () => {
  const unlistedId = "9eac296c-4d60-4189-a0b5-ae71dd9c6ad9";
  const otherId = "c9a97e5d-4a92-4646-a016-53032146d0a1";

  it("archives an unlisted agent via fetchAgent without title collision", async () => {
    const unlisted = makeAgent(unlistedId, { title: "orphaned agent" });
    const other = makeAgent(otherId, { title: `worker ${unlistedId}` });
    const client = new FakeAgentClient([other], [other, unlisted]);
    const result = await archiveAgent(unlistedId.toUpperCase(), {}, async () => client);
    expect(result.data).toEqual({
      agentId: unlistedId,
      status: "archived",
      archivedAt: "2026-11-15T00:00:00.000Z",
    });
    expect(client.fetchAgentsCallCount).toBe(0);
    expect(client.fetchAgentCalls).toEqual([unlistedId]);
    expect(client.archived).toEqual([unlistedId]);
    expect(client.closed).toBe(true);
  });

  it("enforces archived and running checks on fetched unlisted agents", async () => {
    const archivedClient = new FakeAgentClient(
      [],
      [makeAgent(unlistedId, { archivedAt: "2026-11-14T10:00:00.000Z" })],
    );
    await expect(archiveAgent(unlistedId, {}, async () => archivedClient)).rejects.toMatchObject({
      code: "AGENT_ALREADY_ARCHIVED",
    });
    const runningClient = new FakeAgentClient([], [makeAgent(unlistedId, { status: "running" })]);
    await expect(archiveAgent(unlistedId, {}, async () => runningClient)).rejects.toMatchObject({
      code: "AGENT_RUNNING",
    });
  });

  it("reloads and detaches unlisted agents via fetchAgent fallback", async () => {
    const unlisted = makeAgent(unlistedId, { title: "orphaned agent" });
    const reloadClient = new FakeAgentClient([], [unlisted]);
    const detachClient = new FakeAgentClient([], [unlisted]);
    expect((await reloadAgent(unlistedId, {}, async () => reloadClient)).data).toEqual({
      agentId: unlistedId,
      status: "reloaded",
      timelineSize: 3,
    });
    expect((await detachAgent(unlistedId, {}, async () => detachClient)).data).toEqual({
      agentId: unlistedId,
      status: "detached",
    });
  });

  it("does not accept another agent the daemon matched by title for a missing full id", async () => {
    const titled = makeAgent(otherId, { title: unlistedId });
    const client = new FakeAgentClient([], [titled]);
    await expect(archiveAgent(unlistedId, {}, async () => client)).rejects.toMatchObject({
      code: "AGENT_NOT_FOUND",
    });
    expect(client.archived).toEqual([]);
  });

  it("fast-paths full UUIDs via fetchAgent without paginating archived agents", async () => {
    const listed = makeAgent(unlistedId, { title: "existing agent" });
    const client = new FakeAgentClient([listed], [listed]);

    const result = await archiveAgent(unlistedId.toUpperCase(), {}, async () => client);

    expect(result.data).toEqual({
      agentId: unlistedId,
      status: "archived",
      archivedAt: "2026-11-15T00:00:00.000Z",
    });
    expect(client.fetchAgentCalls).toEqual([unlistedId]);
    expect(client.fetchAgentsCallCount).toBe(0);
  });

  it("throws AGENT_NOT_FOUND when missing and propagates lookup errors", async () => {
    await expect(
      archiveAgent(unlistedId, {}, async () => new FakeAgentClient([], [])),
    ).rejects.toMatchObject({
      code: "AGENT_NOT_FOUND",
    });
    const failingClient = new FakeAgentClient([], []);
    failingClient.fetchAgentError = new Error('Agent identifier "9eac" is ambiguous');
    await expect(archiveAgent("9eac", {}, async () => failingClient)).rejects.toMatchObject({
      code: "ARCHIVE_FAILED",
    });
    await expect(detachAgent("9eac", {}, async () => failingClient)).rejects.toMatchObject({
      code: "DETACH_FAILED",
      message: 'Failed to detach agent: Agent identifier "9eac" is ambiguous',
    });
  });

  it.each(["AAAA", "AaAa", "aaaa"])("rejects %s when a second match is unlisted", async (query) => {
    const client = new FakeAgentClient([
      makeAgent("aaaa1111"),
      makeAgent(otherId, { title: "AAAA" }),
    ]);
    client.ambiguousPrefix = "aaaa";
    const connect = async () => client;
    await expect(archiveAgent(query, {}, connect)).rejects.toThrow("Ambiguous agent prefix");
    await expect(detachAgent(query, {}, connect)).rejects.toThrow("Ambiguous agent prefix");
    await expect(reloadAgent(query, {}, connect)).rejects.toThrow("Ambiguous agent prefix");
    expect(client.archived).toEqual([]);
    expect(client.detached).toEqual([]);
    expect(client.refreshed).toEqual([]);
  });

  it("does not mistake a lowercase title for a prefix match", async () => {
    const client = new FakeAgentClient([
      makeAgent(otherId, { title: "aaaa" }),
      makeAgent(unlistedId, { title: "AAAA" }),
    ]);
    await archiveAgent("AAAA", {}, async () => client);
    expect(client.archived).toEqual([unlistedId]);
  });

  it("still resolves unique case-insensitive and partial titles via directory fallback", async () => {
    const target = makeAgent("def56780-1111-4111-8111-111111111111", { title: "Fix Archive Flow" });
    const client = new FakeAgentClient([target]);

    const result = await archiveAgent("archive flow", {}, async () => client);

    expect(result.data.agentId).toBe(target.id);
    expect(client.archived).toEqual([target.id]);
  });

  it("asks the daemon to refuse a running agent unless --force is set", async () => {
    const plain = new FakeAgentClient([makeAgent(unlistedId, { status: "idle" })]);
    await archiveAgent(unlistedId, {}, async () => plain);
    expect(plain.archiveOptions).toEqual([{ refuseIfRunning: true }]);

    const forced = new FakeAgentClient([makeAgent(unlistedId, { status: "idle" })]);
    await archiveAgent(unlistedId, { force: true }, async () => forced);
    expect(forced.archiveOptions).toEqual([{ refuseIfRunning: false }]);
  });

  it("maps a daemon running refusal to AGENT_RUNNING", async () => {
    const client = new FakeAgentClient([makeAgent(unlistedId, { status: "idle" })]);
    client.archiveError = new DaemonRpcError({
      requestId: "req-1",
      requestType: "archive_agent_request",
      code: "agent_running",
      error: `Agent ${unlistedId} is currently running`,
    });
    await expect(archiveAgent(unlistedId, {}, async () => client)).rejects.toMatchObject({
      code: "AGENT_RUNNING",
      message: `Agent ${unlistedId.slice(0, 7)} is currently running`,
    });
  });
});
