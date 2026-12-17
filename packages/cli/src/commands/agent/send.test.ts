import { Command } from "commander";
import { describe, expect, it, vi } from "vitest";
import { addSendOptions, buildNoWaitResult, runSendCommand } from "./send.js";

const mockClient = {
  sendAgentMessage: vi.fn(),
  waitForFinish: vi.fn(),
  close: vi.fn().mockResolvedValue(undefined),
};

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: vi.fn(async () => mockClient),
}));

const agentId = "11111111-1111-4111-8111-111111111111";

describe("buildNoWaitResult", () => {
  it("reports the behavior the host applied to an agent's message", () => {
    expect(
      buildNoWaitResult(agentId, {
        deliveryStatus: "queued",
        activeTurnBehavior: "steer",
        guidance: "The agent is idle, so your message starts a turn now.",
      }),
    ).toEqual({
      agentId,
      status: "queued",
      activeTurnBehavior: "steer",
      message: "The agent is idle, so your message starts a turn now.",
    });
  });

  it("leaves the behavior out when the host does not report one", () => {
    expect(buildNoWaitResult(agentId, {})).toEqual({
      agentId,
      status: "sent",
      message: "Message sent, not waiting for completion",
    });
  });
});

describe("runSendCommand soft-steer options", () => {
  it("forwards deliveryClass, maxQueueWaitMs, and originTransport to daemon client", async () => {
    mockClient.sendAgentMessage.mockResolvedValueOnce({
      deliveryStatus: "queued",
      activeTurnBehavior: "queue",
      guidance: "Queued.",
    });
    const cmd = addSendOptions(new Command("send"));
    await runSendCommand(
      agentId,
      "BLOCKED: waiting on review",
      {
        behavior: "queue",
        deliveryClass: "1",
        maxQueueWait: "120",
        originTransport: "local",
        wait: false,
      },
      cmd,
    );

    expect(mockClient.sendAgentMessage).toHaveBeenCalledWith(
      agentId,
      "BLOCKED: waiting on review",
      expect.objectContaining({
        activeTurnBehavior: "queue",
        deliveryClass: 1,
        maxQueueWaitMs: 120_000,
        originTransport: "local",
      }),
    );
  });

  it("maps --max-queue-wait inf to null", async () => {
    mockClient.sendAgentMessage.mockResolvedValueOnce({
      deliveryStatus: "queued",
      activeTurnBehavior: "queue",
    });
    const cmd = addSendOptions(new Command("send"));
    await runSendCommand(
      agentId,
      "ack",
      {
        behavior: "queue",
        deliveryClass: "3",
        maxQueueWait: "inf",
        wait: false,
      },
      cmd,
    );

    expect(mockClient.sendAgentMessage).toHaveBeenLastCalledWith(
      agentId,
      "ack",
      expect.objectContaining({
        deliveryClass: 3,
        maxQueueWaitMs: null,
      }),
    );
  });

  it("rejects empty --max-queue-wait instead of parsing as 0ms", async () => {
    const cmd = addSendOptions(new Command("send"));
    await expect(
      runSendCommand(
        agentId,
        "ack",
        {
          behavior: "queue",
          maxQueueWait: "   ",
          wait: false,
        },
        cmd,
      ),
    ).rejects.toMatchObject({ code: "INVALID_MAX_QUEUE_WAIT" });
  });
});
