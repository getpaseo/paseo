import { Command } from "commander";
import { afterEach, describe, expect, it, vi } from "vitest";
import { connectToDaemon } from "../../utils/client.js";
import { addSendOptions, buildNoWaitResult, runSendCommand } from "./send.js";

vi.mock("../../utils/client.js", () => ({ connectToDaemon: vi.fn() }));

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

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

describe("message batchability flags", () => {
  it.each([
    [[], undefined],
    [["--batchable"], true],
    [["--no-batchable"], false],
  ] as const)("parses %j as %s", (flags, batchable) => {
    const command = addSendOptions(new Command());
    command.parse(["agent", "prompt", ...flags], { from: "user" });
    expect(command.opts().batchable).toBe(batchable);
  });

  it.each([true, false])("refuses batchable=%s against an older daemon", async (batchable) => {
    const sendAgentMessage = vi.fn();
    const close = vi.fn().mockResolvedValue(undefined);
    vi.mocked(connectToDaemon).mockResolvedValue({
      getLastServerInfoMessage: () => ({ features: {} }),
      sendAgentMessage,
      close,
    } as unknown as Awaited<ReturnType<typeof connectToDaemon>>);
    await expect(
      runSendCommand(
        agentId,
        "prompt",
        {
          behavior: "queue",
          batchable,
          wait: false,
        },
        new Command(),
      ),
    ).rejects.toMatchObject({
      code: "QUEUE_BATCHABLE_UNSUPPORTED",
      message: "Update the Paseo host to use --batchable or --no-batchable.",
    });
    expect(sendAgentMessage).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  });

  it("passes false through when the host supports it and the agent uses the queue default", async () => {
    vi.stubEnv("PASEO_AGENT_ID", "sender");
    const sendAgentMessage = vi.fn().mockResolvedValue({ deliveryStatus: "queued" });
    vi.mocked(connectToDaemon).mockResolvedValue({
      getLastServerInfoMessage: () => ({ features: { agentQueueBatchable: true } }),
      sendAgentMessage,
      close: vi.fn().mockResolvedValue(undefined),
    } as unknown as Awaited<ReturnType<typeof connectToDaemon>>);
    await runSendCommand(agentId, "prompt", { batchable: false, wait: false }, new Command());
    expect(sendAgentMessage).toHaveBeenCalledWith(
      agentId,
      "prompt",
      expect.objectContaining({ sourceAgentId: "sender", batchable: false }),
    );
  });
  it.each(["steer", "interrupt"] as const)(
    "passes an opt-in through on a person's %s",
    async (behavior) => {
      vi.stubEnv("PASEO_AGENT_ID", "");
      const sendAgentMessage = vi.fn().mockResolvedValue({});
      vi.mocked(connectToDaemon).mockResolvedValue({
        getLastServerInfoMessage: () => ({ features: { agentQueueBatchable: true } }),
        sendAgentMessage,
        close: vi.fn().mockResolvedValue(undefined),
      } as unknown as Awaited<ReturnType<typeof connectToDaemon>>);
      await runSendCommand(
        agentId,
        "prompt",
        { behavior, batchable: true, wait: false },
        new Command(),
      );
      expect(sendAgentMessage).toHaveBeenCalledWith(
        agentId,
        "prompt",
        expect.objectContaining({ activeTurnBehavior: behavior, batchable: true }),
      );
    },
  );
});
