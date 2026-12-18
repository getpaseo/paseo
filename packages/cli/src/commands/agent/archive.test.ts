import { describe, expect, it } from "vitest";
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
  readonly refreshed: string[] = [];
  readonly detached: string[] = [];
  readonly fetchAgentCalls: string[] = [];
  fetchAgentsCallCount = 0;
  fetchAgentError: Error | null = null;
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
    const exact = this.stored.find((e) => e.id === agentId);
    if (exact) return { agent: exact };
    const prefixMatches = this.stored.filter((e) => e.id.startsWith(agentId));
    if (prefixMatches.length === 1) return { agent: prefixMatches[0] };
    if (prefixMatches.length > 1) {
      throw new Error(
        `Agent identifier "${agentId}" is ambiguous (${prefixMatches.map((e) => e.id.slice(0, 8)).join(", ")})`,
      );
    }
    const titleMatches = this.stored.filter((e) => e.title === agentId);
    if (titleMatches.length === 1) return { agent: titleMatches[0] };
    if (titleMatches.length > 1) {
      throw new Error(
        `Agent title "${agentId}" is ambiguous (${titleMatches.map((e) => e.id.slice(0, 8)).join(", ")})`,
      );
    }
    return null;
  }

  async archiveAgent(agentId: string) {
    this.archived.push(agentId);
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

  it("rejects ambiguous ID prefixes instead of mutating the first or a title-matched agent", async () => {
    const first = makeAgent("aaaa1111-1111-4111-8111-111111111111", { title: "First worker" });
    const second = makeAgent("aaaa2222-2222-4222-8222-222222222222", { title: "Second worker" });
    const titleHijack = makeAgent("bbbb3333-3333-4333-8333-333333333333", {
      title: "Investigate aaaa crash",
    });

    const archiveClient = new FakeAgentClient([first, second]);
    await expect(archiveAgent("aaaa", {}, async () => archiveClient)).rejects.toMatchObject({
      code: "ARCHIVE_FAILED",
      message: expect.stringContaining('Agent identifier "aaaa" is ambiguous'),
    });
    expect(archiveClient.archived).toEqual([]);

    const uppercaseClient = new FakeAgentClient([first, second]);
    await expect(archiveAgent("AAAA", {}, async () => uppercaseClient)).rejects.toMatchObject({
      code: "ARCHIVE_FAILED",
      message: expect.stringContaining('Agent identifier "AAAA" is ambiguous'),
    });
    expect(uppercaseClient.archived).toEqual([]);

    const hijackClient = new FakeAgentClient([first, second, titleHijack]);
    await expect(archiveAgent("aaaa", {}, async () => hijackClient)).rejects.toMatchObject({
      code: "ARCHIVE_FAILED",
      message: expect.stringContaining('Agent identifier "aaaa" is ambiguous'),
    });
    expect(hijackClient.archived).toEqual([]);

    const detachClient = new FakeAgentClient([first, second]);
    await expect(detachAgent("aaaa", {}, async () => detachClient)).rejects.toMatchObject({
      code: "DETACH_FAILED",
      message: expect.stringContaining('Agent identifier "aaaa" is ambiguous'),
    });
    expect(detachClient.detached).toEqual([]);

    const reloadClient = new FakeAgentClient([first, second]);
    await expect(reloadAgent("aaaa", {}, async () => reloadClient)).rejects.toMatchObject({
      code: "RELOAD_FAILED",
      message: expect.stringContaining('Agent identifier "aaaa" is ambiguous'),
    });
    expect(reloadClient.refreshed).toEqual([]);
  });

  it("still resolves unique case-insensitive and partial titles via directory fallback", async () => {
    const target = makeAgent("def56780-1111-4111-8111-111111111111", { title: "Fix Archive Flow" });
    const client = new FakeAgentClient([target]);

    const result = await archiveAgent("archive flow", {}, async () => client);

    expect(result.data.agentId).toBe(target.id);
    expect(client.archived).toEqual([target.id]);
  });
});
