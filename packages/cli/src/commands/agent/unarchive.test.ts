import { describe, expect, it } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { createCliForArgv, KNOWN_CLI_COMMANDS } from "../../cli.js";
import { createAgentCommand } from "./index.js";
import { unarchiveAgent, type AgentUnarchiveClient } from "./unarchive.js";

function makeAgent(
  id: string,
  overrides: Partial<AgentSnapshotPayload> = {},
): AgentSnapshotPayload {
  return {
    id,
    title: null,
    status: "closed",
    archivedAt: "2026-11-14T10:00:00.000Z",
    ...overrides,
  } as AgentSnapshotPayload;
}

class FakeUnarchiveClient implements AgentUnarchiveClient {
  readonly unarchived: string[] = [];
  readonly fetchAgentCalls: string[] = [];
  fetchAgentsCallCount = 0;
  fetchAgentError: Error | null = null;
  unarchiveError: Error | null = null;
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
    const found =
      this.stored.find((e) => e.id === agentId) ??
      this.stored.find((e) => e.id.startsWith(agentId)) ??
      this.stored.find((e) => e.title === agentId);
    return found ? { agent: found } : null;
  }

  async unarchiveAgent(agentId: string) {
    if (this.unarchiveError) throw this.unarchiveError;
    this.unarchived.push(agentId);
  }

  async close() {
    this.closed = true;
  }
}

describe("unarchiveAgent", () => {
  const archivedId = "9eac296c-4d60-4189-a0b5-ae71dd9c6ad9";
  const otherId = "c9a97e5d-4a92-4646-a016-53032146d0a1";

  it("unarchives an archived agent by full UUID without paginating directory", async () => {
    const archived = makeAgent(archivedId, { title: "archived task" });
    const client = new FakeUnarchiveClient([], [archived]);

    const result = await unarchiveAgent(archivedId.toUpperCase(), {}, async () => client);

    expect(result.data).toEqual({
      agentId: archivedId,
      status: "unarchived",
    });
    expect(client.fetchAgentsCallCount).toBe(0);
    expect(client.fetchAgentCalls).toEqual([archivedId]);
    expect(client.unarchived).toEqual([archivedId]);
    expect(client.closed).toBe(true);
  });

  it("resolves an archived agent by case-insensitive partial title via directory fallback", async () => {
    const target = makeAgent("def56780-1111-4111-8111-111111111111", {
      title: "Fix Unarchive Flow",
    });
    const client = new FakeUnarchiveClient([target]);

    const result = await unarchiveAgent("unarchive flow", {}, async () => client);

    expect(result.data).toEqual({
      agentId: target.id,
      status: "unarchived",
    });
    expect(client.unarchived).toEqual([target.id]);
    expect(client.closed).toBe(true);
  });

  it("rejects empty ID, missing agent, and active non-archived agent", async () => {
    await expect(
      unarchiveAgent("   ", {}, async () => new FakeUnarchiveClient([])),
    ).rejects.toMatchObject({
      code: "MISSING_AGENT_ID",
    });

    const missingClient = new FakeUnarchiveClient([], [makeAgent(otherId, { title: archivedId })]);
    await expect(unarchiveAgent(archivedId, {}, async () => missingClient)).rejects.toMatchObject({
      code: "AGENT_NOT_FOUND",
    });
    expect(missingClient.unarchived).toEqual([]);
    expect(missingClient.closed).toBe(true);

    const activeClient = new FakeUnarchiveClient([], [makeAgent(archivedId, { archivedAt: null })]);
    await expect(unarchiveAgent(archivedId, {}, async () => activeClient)).rejects.toMatchObject({
      code: "AGENT_NOT_ARCHIVED",
    });
    expect(activeClient.unarchived).toEqual([]);
    expect(activeClient.closed).toBe(true);
  });

  it("wraps host unarchive errors as UNARCHIVE_FAILED and closes client", async () => {
    const client = new FakeUnarchiveClient([], [makeAgent(archivedId)]);
    client.unarchiveError = new Error("Update the host to unarchive an agent without reloading.");

    await expect(unarchiveAgent(archivedId, {}, async () => client)).rejects.toMatchObject({
      code: "UNARCHIVE_FAILED",
      message:
        "Failed to unarchive agent: Update the host to unarchive an agent without reloading.",
    });
    expect(client.closed).toBe(true);
  });

  it("registers both top-level `paseo unarchive` and `paseo agent unarchive`", async () => {
    expect(KNOWN_CLI_COMMANDS.has("unarchive")).toBe(true);
    const rootProgram = await createCliForArgv(["unarchive", "--help"]);
    expect(rootProgram.commands.some((cmd) => cmd.name() === "unarchive")).toBe(true);

    const agentCmd = createAgentCommand();
    expect(agentCmd.commands.some((cmd) => cmd.name() === "unarchive")).toBe(true);
  });
});
