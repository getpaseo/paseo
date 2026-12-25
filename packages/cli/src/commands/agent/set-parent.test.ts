import { describe, expect, it } from "vitest";
import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";
import { setAgentParent, type AgentSetParentClient } from "./set-parent.js";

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

class FakeSetParentClient implements AgentSetParentClient {
  readonly calls: Array<{
    agentId: string;
    parentAgentId: string;
    options?: { parentServerId?: string };
  }> = [];
  setParentError: Error | null = null;
  closed = false;

  constructor(private readonly stored: AgentSnapshotPayload[]) {}

  async fetchAgents() {
    return { entries: this.stored.map((agent) => ({ agent })), pageInfo: { nextCursor: null } };
  }

  async fetchAgent({ agentId }: { agentId: string }) {
    const found =
      this.stored.find((e) => e.id === agentId) ??
      this.stored.find((e) => e.id.startsWith(agentId)) ??
      this.stored.find((e) => e.title === agentId);
    return found ? { agent: found } : null;
  }

  async setAgentParent(
    agentId: string,
    parentAgentId: string,
    options?: { parentServerId?: string },
  ) {
    if (this.setParentError) throw this.setParentError;
    this.calls.push({ agentId, parentAgentId, options });
  }

  async close() {
    this.closed = true;
  }
}

describe("paseo agent set-parent", () => {
  const childId = "9eac296c-4d60-4189-a0b5-ae71dd9c6ad9";
  const parentId = "c9a97e5d-4a92-4646-a016-53032146d0a1";

  it("resolves both target and local parent and attaches them", async () => {
    const client = new FakeSetParentClient([
      makeAgent(childId, { title: "Worker" }),
      makeAgent(parentId, { title: "Coordinator" }),
    ]);

    const result = await setAgentParent("9eac", "c9a9", {}, async () => client);

    expect(result.data).toEqual({
      agentId: childId,
      parentAgentId: parentId,
      parentServerId: null,
      status: "attached",
    });
    expect(client.calls).toEqual([
      { agentId: childId, parentAgentId: parentId, options: undefined },
    ]);
    expect(client.closed).toBe(true);
  });

  it("passes remote parent id directly when --parent-server is provided", async () => {
    const client = new FakeSetParentClient([makeAgent(childId, { title: "Worker" })]);

    const result = await setAgentParent(
      childId,
      "remote-parent-42",
      { parentServer: "srv_remote" },
      async () => client,
    );

    expect(result.data).toEqual({
      agentId: childId,
      parentAgentId: "remote-parent-42",
      parentServerId: "srv_remote",
      status: "attached",
    });
    expect(client.calls).toEqual([
      {
        agentId: childId,
        parentAgentId: "remote-parent-42",
        options: { parentServerId: "srv_remote" },
      },
    ]);
  });

  it("reports missing target, missing local parent, and daemon rejections", async () => {
    await expect(
      setAgentParent(childId, parentId, {}, async () => new FakeSetParentClient([])),
    ).rejects.toMatchObject({ code: "AGENT_NOT_FOUND" });

    await expect(
      setAgentParent(
        childId,
        parentId,
        {},
        async () => new FakeSetParentClient([makeAgent(childId)]),
      ),
    ).rejects.toMatchObject({ code: "PARENT_AGENT_NOT_FOUND" });

    const failing = new FakeSetParentClient([makeAgent(childId), makeAgent(parentId)]);
    failing.setParentError = new Error(
      "Cannot set agent parent: relationship would create a cycle",
    );
    await expect(setAgentParent(childId, parentId, {}, async () => failing)).rejects.toMatchObject({
      code: "SET_PARENT_FAILED",
      message:
        "Failed to set agent parent: Cannot set agent parent: relationship would create a cycle",
    });
  });
});
