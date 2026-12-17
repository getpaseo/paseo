import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { addQueueOptions, runQueueCommand } from "./queue.js";

const mockClient = {
  fetchAgent: vi.fn(),
  listAgentQueue: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
};

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => mockClient),
}));

describe("paseo agent queue", () => {
  it("resolves agent prefix and returns held, readiness, and queued items", async () => {
    const agentId = "11111111-1111-4111-8111-111111111111";
    mockClient.fetchAgent.mockResolvedValueOnce({ agent: { id: agentId } });
    mockClient.listAgentQueue.mockResolvedValueOnce({
      held: false,
      readiness: {
        isRunning: true,
        isCompacting: false,
        canSteer: true,
        pendingPermissionsCount: 0,
        nosteerUntil: null,
        steerBlockedReason: null,
      },
      items: [
        {
          id: "msg-1",
          seq: 1,
          enqueuedAt: "2026-12-10T12:00:00.000Z",
          text: "BLOCKED",
          sender: { kind: "agent_message", agentId: "worker-1" },
          held: false,
          state: "queued",
          deliveryClass: 1,
          maxQueueWaitMs: 120_000,
          steerEligibleAt: "2026-12-10T12:02:00.000Z",
          originTransport: "local",
        },
      ],
    });

    const cmd = addQueueOptions(new Command("queue"));
    const result = await runQueueCommand("11111111", {}, cmd);

    expect(mockClient.fetchAgent).toHaveBeenCalledWith({ agentId: "11111111" });
    expect(mockClient.listAgentQueue).toHaveBeenCalledWith(agentId);
    expect(result.type).toBe("single");
    expect(result.data).toMatchObject({
      agentId,
      held: false,
      readiness: {
        isRunning: true,
        canSteer: true,
        steerBlockedReason: null,
      },
      items: [{ id: "msg-1", deliveryClass: 1, maxQueueWaitMs: 120_000 }],
    });
  });

  it("throws AGENT_NOT_FOUND when agent does not exist", async () => {
    mockClient.fetchAgent.mockResolvedValueOnce(null);
    const cmd = addQueueOptions(new Command("queue"));
    await expect(runQueueCommand("missing", {}, cmd)).rejects.toMatchObject({
      code: "AGENT_NOT_FOUND",
    });
  });
});
