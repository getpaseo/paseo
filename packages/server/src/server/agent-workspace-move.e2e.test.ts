import { mkdir } from "node:fs/promises";
import path from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { createDaemonTestContext } from "./test-utils/daemon-test-context.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";

async function setup(
  provider: "codex" | "claude",
  options: Parameters<typeof createTestAgentClients>[0] = {},
) {
  const ctx = await createDaemonTestContext({ agentClients: createTestAgentClients(options) });
  onTestFinished(ctx.cleanup);
  const { client, daemon } = ctx;
  const { agentStorage, agentManager } = daemon.daemon;
  const cwd = path.join(daemon.workDir, "second");
  await mkdir(cwd);
  const agent = await client.createAgent({ provider, cwd: daemon.workDir });
  const other = await client.createAgent({ provider, cwd });
  const sourceWorkspaceId = (await agentStorage.get(agent.id))!.workspaceId!;
  const workspaceId = (await agentStorage.get(other.id))!.workspaceId!;
  const input = { agentId: agent.id, sourceWorkspaceId, workspaceId };
  const move = () => client.moveAgentToWorkspace(input);
  return { client, agent, agentManager, agentStorage, input, move, cwd };
}

it.each(["codex", "claude"] as const)(
  "resumes the same %s conversation in the destination and keeps its history",
  async (provider) => {
    const { client, agent, agentStorage, agentManager, input, move, cwd } = await setup(provider);
    await client.sendMessage(agent.id, "Remember Bluebird");
    expect((await client.waitForFinish(agent.id, 10000)).status).toBe("idle");
    const sessionId = agentManager.getAgent(agent.id)?.persistence?.sessionId;
    expect(sessionId).toBeTruthy();
    await move();
    expect(await agentStorage.get(agent.id)).toMatchObject({
      cwd,
      workspaceId: input.workspaceId,
      persistence: { sessionId },
    });
    expect(agentManager.getAgent(agent.id)?.config.cwd).toBe(cwd);
    await expect(move()).rejects.toThrow("original workspace");
    await agentManager.closeAgent(agent.id);
    await agentManager.loadAgentFromRecord(agent.id);
    expect(agentManager.getAgent(agent.id)?.config.cwd).toBe(cwd);
    await client.switchAgentProvider(agent.id, {
      provider: provider === "claude" ? "codex" : "claude",
    });
    expect(agentManager.getAgent(agent.id)?.config.cwd).toBe(cwd);
    const timeline = await client.fetchAgentTimeline(agent.id, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    expect(
      timeline.entries.some(
        ({ item }) => item.type === "user_message" && item.text.includes("Bluebird"),
      ),
    ).toBe(true);
  },
);

it("leaves the original workspace usable when resume fails", async () => {
  const beforeResumeSession = vi.fn().mockRejectedValueOnce(new Error("resume failed"));
  const { agent, agentManager, agentStorage, move, input } = await setup("claude", {
    beforeResumeSession,
  });
  await agentManager.runAgent(agent.id, "hello");
  await expect(move()).rejects.toThrow("resume failed");
  expect(await agentStorage.get(agent.id)).toMatchObject({
    cwd: agent.cwd,
    workspaceId: input.sourceWorkspaceId,
  });
  await agentManager.loadAgentFromRecord(agent.id);
  expect(agentManager.getAgent(agent.id)?.config.cwd).toBe(agent.cwd);
});

it("refuses a move while a reply is in flight without interrupting it", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const beforeTurnComplete = vi.fn(() => gate);
  const { agent, agentManager, move } = await setup("codex", { beforeTurnComplete });
  const reply = agentManager.runAgent(agent.id, "hello");
  try {
    await vi.waitFor(() => expect(beforeTurnComplete).toHaveBeenCalled());
    await expect(move()).rejects.toThrow("pending work");
    expect(agentManager.hasInFlightRun(agent.id)).toBe(true);
  } finally {
    release();
    await reply;
  }
  await move();
});

it("does not close the source for an unknown destination", async () => {
  const { client, agent, agentManager, input } = await setup("codex");
  const original = agentManager.getAgent(agent.id);
  await expect(
    client.moveAgentToWorkspace({ ...input, workspaceId: "wks_missing" }),
  ).rejects.toThrow("unavailable");
  expect(agentManager.getAgent(agent.id)?.session).toBe(original?.session);
});

it("moves a persisted conversation after idle cleanup", async () => {
  const { agent, agentManager, move, cwd } = await setup("claude");
  await agentManager.runAgent(agent.id, "hello");
  const handle = agentManager.getAgent(agent.id)?.persistence;
  await agentManager.closeAgent(agent.id);
  await move();
  const resumed = agentManager.getAgent(agent.id);
  expect(resumed?.config.cwd).toBe(cwd);
  expect(resumed?.persistence?.sessionId).toEqual(handle?.sessionId);
});
