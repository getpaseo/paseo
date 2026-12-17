import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockClient, connectToDaemonMock } = vi.hoisted(() => {
  const client = {
    sendAgentMessage: vi.fn(),
    close: vi.fn().mockResolvedValue(undefined),
  };
  return {
    mockClient: client,
    connectToDaemonMock: vi.fn().mockResolvedValue(client),
  };
});

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: connectToDaemonMock,
}));

import { addSendOptions, buildNoWaitResult, runSendCommand } from "./send.js";

const agentId = "11111111-1111-4111-8111-111111111111";

beforeEach(() => {
  mockClient.sendAgentMessage.mockReset();
  mockClient.close.mockClear();
  connectToDaemonMock.mockClear();
});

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
describe("runSendCommand --origin and PASEO_SEND_ORIGIN", () => {
  it("forwards explicit --origin as sourceOrigin and overrides PASEO_AGENT_ID", async () => {
    const prevAgent = process.env.PASEO_AGENT_ID;
    const prevOrigin = process.env.PASEO_SEND_ORIGIN;
    process.env.PASEO_AGENT_ID = "agent-env-1";
    process.env.PASEO_SEND_ORIGIN = "env-origin";
    try {
      mockClient.sendAgentMessage.mockResolvedValueOnce({
        deliveryStatus: "queued",
        activeTurnBehavior: "queue",
      });
      const cmd = addSendOptions(new Command("send"));
      await runSendCommand(agentId, "ping", { origin: " load-watch ", wait: false }, cmd);
      expect(mockClient.sendAgentMessage).toHaveBeenLastCalledWith(
        agentId,
        "ping",
        expect.objectContaining({
          sourceAgentId: undefined,
          sourceOrigin: "load-watch",
        }),
      );
    } finally {
      if (prevAgent === undefined) delete process.env.PASEO_AGENT_ID;
      else process.env.PASEO_AGENT_ID = prevAgent;
      if (prevOrigin === undefined) delete process.env.PASEO_SEND_ORIGIN;
      else process.env.PASEO_SEND_ORIGIN = prevOrigin;
    }
  });

  it("uses PASEO_SEND_ORIGIN when PASEO_AGENT_ID is unset and prefers PASEO_AGENT_ID when set", async () => {
    const prevAgent = process.env.PASEO_AGENT_ID;
    const prevOrigin = process.env.PASEO_SEND_ORIGIN;
    delete process.env.PASEO_AGENT_ID;
    process.env.PASEO_SEND_ORIGIN = "cron-watcher";
    try {
      mockClient.sendAgentMessage.mockResolvedValueOnce({
        deliveryStatus: "queued",
        activeTurnBehavior: "queue",
      });
      const cmd = addSendOptions(new Command("send"));
      await runSendCommand(agentId, "stall alert", { wait: false }, cmd);
      expect(mockClient.sendAgentMessage).toHaveBeenLastCalledWith(
        agentId,
        "stall alert",
        expect.objectContaining({
          sourceAgentId: undefined,
          sourceOrigin: "cron-watcher",
        }),
      );

      process.env.PASEO_AGENT_ID = "agent-env-2";
      mockClient.sendAgentMessage.mockResolvedValueOnce({
        deliveryStatus: "queued",
        activeTurnBehavior: "queue",
      });
      await runSendCommand(agentId, "peer ping", { wait: false }, cmd);
      const lastCall = mockClient.sendAgentMessage.mock.calls.at(-1)?.[2] as Record<
        string,
        unknown
      >;
      expect(lastCall.sourceAgentId).toBe("agent-env-2");
      expect(lastCall.sourceOrigin).toBeUndefined();
    } finally {
      if (prevAgent === undefined) delete process.env.PASEO_AGENT_ID;
      else process.env.PASEO_AGENT_ID = prevAgent;
      if (prevOrigin === undefined) delete process.env.PASEO_SEND_ORIGIN;
      else process.env.PASEO_SEND_ORIGIN = prevOrigin;
    }
  });

  it("rejects blank, over-long, or control-character --origin", async () => {
    const cmd = addSendOptions(new Command("send"));
    for (const bad of ["   ", "x".repeat(129), "load\nwatch", "\u001b[31malert", "\u0007"]) {
      await expect(
        runSendCommand(agentId, "ping", { origin: bad, wait: false }, cmd),
      ).rejects.toMatchObject({ code: "INVALID_ORIGIN" });
    }
  });
});
