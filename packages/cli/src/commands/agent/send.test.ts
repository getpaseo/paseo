import { Command } from "commander";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { renderAsync, createOutputOptions } from "../../output/index.js";
import { addSendOptions, buildNoWaitResult, runSendCommand } from "./send.js";

const agentId = "11111111-1111-4111-8111-111111111111";
const mocks = vi.hoisted(() => ({
  sendAgentMessage: vi.fn(),
  close: vi.fn(),
  connectToDaemon: vi.fn(),
}));

vi.mock("../../utils/client.js", () => ({
  connectToDaemon: mocks.connectToDaemon,
  getDaemonHost: vi.fn(() => "ws://127.0.0.1:6767"),
}));

beforeEach(() => {
  mocks.sendAgentMessage.mockReset();
  mocks.sendAgentMessage.mockResolvedValue({
    deliveryStatus: "queued",
    messageId: "generated-message",
  });
  mocks.close.mockReset();
  mocks.connectToDaemon.mockReset();
  mocks.connectToDaemon.mockResolvedValue({
    sendAgentMessage: mocks.sendAgentMessage,
    close: mocks.close,
  });
  delete process.env.PASEO_AGENT_ID;
});

describe("message identity", () => {
  it("accepts a stable message ID in the command surface", async () => {
    const command = addSendOptions(new Command());
    command.action(() => {});

    await command.parseAsync(["target", "message", "--message-id", "bgrun-123"], {
      from: "user",
    });

    expect(command.opts().messageId).toBe("bgrun-123");
  });

  it("forwards the stable message ID to the daemon client", async () => {
    await runSendCommand(
      agentId,
      "completion callback",
      {
        daemonTarget: { kind: "endpoint", host: "example.test:12345" },
        wait: false,
        messageId: "bgrun-123",
      },
      {} as never,
    );

    expect(mocks.sendAgentMessage).toHaveBeenCalledWith(agentId, "completion callback", {
      images: undefined,
      sourceAgentId: undefined,
      activeTurnBehavior: undefined,
      messageId: "bgrun-123",
    });
  });

  it("prints the generated message ID in no-wait JSON", async () => {
    const result = await runSendCommand(
      agentId,
      "Example prompt",
      {
        daemonTarget: { kind: "endpoint", host: "example.test:12345" },
        wait: false,
      },
      new Command(),
    );
    const json = await renderAsync(result, createOutputOptions({ format: "json" }));
    expect(JSON.parse(json)).toMatchObject({
      agentId,
      messageId: "generated-message",
      status: "queued",
    });
  });

  it("rejects a blank message ID before connecting", async () => {
    await expect(
      runSendCommand(
        agentId,
        "completion callback",
        {
          daemonTarget: { kind: "endpoint", host: "example.test:12345" },
          wait: false,
          messageId: "   ",
        },
        {} as never,
      ),
    ).rejects.toMatchObject({ code: "INVALID_MESSAGE_ID" });
    expect(mocks.connectToDaemon).not.toHaveBeenCalled();
    expect(mocks.sendAgentMessage).not.toHaveBeenCalled();
  });
});

describe("runSendCommand prompt sources", () => {
  const daemonTarget = { kind: "endpoint" as const, host: "example.test:12345" };

  it.each([
    { prompt: "hello", options: { prompt: "again" } },
    { prompt: "hello", options: { promptFile: "prompt.txt" } },
    { prompt: undefined, options: { prompt: "hello", promptFile: "prompt.txt" } },
  ])("rejects more than one: $prompt $options", async ({ prompt, options }) => {
    await expect(
      runSendCommand(agentId, prompt, { ...options, daemonTarget }, new Command()),
    ).rejects.toMatchObject({ code: "CONFLICTING_PROMPT_INPUT" });
  });
});

describe("buildNoWaitResult", () => {
  it("reports the behavior the host applied to an agent's message", () => {
    expect(
      buildNoWaitResult(agentId, {
        messageId: "implementation-result",
        deliveryStatus: "queued",
        activeTurnBehavior: "steer",
        guidance: "The agent is idle, so your message starts a turn now.",
      }),
    ).toEqual({
      agentId,
      messageId: "implementation-result",
      status: "queued",
      activeTurnBehavior: "steer",
      message: "The agent is idle, so your message starts a turn now.",
    });
  });

  it("reports dispatched disposition and post-attempt guidance when not queued", () => {
    expect(
      buildNoWaitResult(agentId, {
        messageId: "implementation-result",
        disposition: "steered",
        activeTurnBehavior: "steer",
        guidance:
          "Steered the running turn. The agent reads your message at its next step and keeps working.",
      }),
    ).toEqual({
      agentId,
      messageId: "implementation-result",
      status: "sent",
      disposition: "steered",
      activeTurnBehavior: "steer",
      message:
        "Steered the running turn. The agent reads your message at its next step and keeps working.",
    });
  });

  it("leaves the behavior out when the host does not report one", () => {
    expect(buildNoWaitResult(agentId, { messageId: "implementation-result" })).toEqual({
      agentId,
      messageId: "implementation-result",
      status: "sent",
      message: "Message sent, not waiting for completion",
    });
  });
});
