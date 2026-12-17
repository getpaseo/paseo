import { describe, expect, it, vi } from "vitest";
import { Command } from "commander";
import { connectToDaemon } from "../../utils/client.js";
import { addSendOptions, buildNoWaitResult, runSendCommand } from "./send.js";

vi.mock("../../utils/client.js", () => ({ connectToDaemon: vi.fn() }));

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

it("sends the requested steer mode and displays the daemon's rejection", async () => {
  const rejection = "A steer cannot change the mode of a running turn.";
  const sendAgentMessage = vi.fn().mockRejectedValue(new Error(rejection));
  const close = vi.fn().mockResolvedValue(undefined);
  const client = { sendAgentMessage, close } as unknown as Awaited<
    ReturnType<typeof connectToDaemon>
  >;
  vi.mocked(connectToDaemon).mockResolvedValue(client);
  const cmd = addSendOptions(new Command());
  cmd.parse([agentId, "Change course", "--behavior", "steer", "--mode", "mode-b"], {
    from: "user",
  });

  await expect(runSendCommand(agentId, "Change course", cmd.opts(), cmd)).rejects.toMatchObject({
    code: "SEND_FAILED",
    message: expect.stringContaining(rejection),
  });
  expect(sendAgentMessage).toHaveBeenCalledWith(
    agentId,
    "Change course",
    expect.objectContaining({ activeTurnBehavior: "steer", sessionMode: "mode-b" }),
  );
  expect(close).toHaveBeenCalledOnce();
});
