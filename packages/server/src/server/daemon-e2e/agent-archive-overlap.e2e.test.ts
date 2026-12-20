import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test.each([
  { name: "another archive", closeOnly: false, failChildClose: false, running: false },
  { name: "a runtime close", closeOnly: true, failChildClose: false, running: false },
  { name: "an archive of a running agent", closeOnly: false, failChildClose: false, running: true },
  {
    name: "an archive with a child close failure",
    closeOnly: false,
    failChildClose: true,
    running: false,
  },
])(
  "an archive overlapping $name reports the outcome to both callers",
  async ({ closeOnly, failChildClose, running }) => {
    const artifactRoot = path.resolve(".artifacts");
    mkdirSync(artifactRoot, { recursive: true });
    const cwd = mkdtempSync(path.join(artifactRoot, "archive-overlap-"));
    const closeStarted = Promise.withResolvers<void>();
    const releaseClose = Promise.withResolvers<void>();
    let closeCount = 0;
    const turnStarted = Promise.withResolvers<void>();
    const finishTurn = Promise.withResolvers<void>();
    let interruptions = 0;
    const provider = createTestAgentClient("codex", {
      async beforeTurnComplete() {
        turnStarted.resolve();
        await finishTurn.promise;
      },
      onInterrupt() {
        interruptions++;
        finishTurn.resolve();
      },
      async closeSession() {
        closeCount++;
        if (closeCount === 1) {
          closeStarted.resolve();
          await releaseClose.promise;
        } else if (failChildClose && closeCount === 2) {
          throw new Error("Child provider session failed to close");
        }
      },
    });
    let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
    const clients: DaemonClient[] = [];
    try {
      daemon = await createTestPaseoDaemon({
        paseoHomeRoot: path.join(cwd, "home"),
        workDir: path.join(cwd, "static"),
        pluginsEnabled: false,
        agentClients: { codex: provider },
      });
      const url = `ws://127.0.0.1:${daemon.port}/ws`;
      const first = new DaemonClient({ url });
      const second = new DaemonClient({ url });
      clients.push(first, second);
      await Promise.all(clients.map((client) => client.connect()));
      const agent = await first.createAgent({ config: { provider: "codex", cwd } });
      if (failChildClose) {
        await first.createAgent({
          config: { provider: "codex", cwd },
          workspaceId: agent.workspaceId,
          labels: { [PARENT_AGENT_ID_LABEL]: agent.id },
        });
      }
      if (running) {
        await first.sendMessage(agent.id, "Start a turn");
        await turnStarted.promise;
      }
      function outcome<T>(request: Promise<T>) {
        return request.catch((error: unknown) => ({ error: String(error) }));
      }
      const earlier = outcome(
        closeOnly
          ? daemon.daemon.agentManager.closeAgent(agent.id).then(() => null)
          : first.archiveAgent(agent.id),
      );
      await closeStarted.promise;
      const later = outcome(second.archiveAgent(agent.id));
      // Dispatch a subsequent RPC on the same connection before releasing provider close.
      await second.fetchAgents();
      releaseClose.resolve();
      const [previous, archive] = await Promise.all([earlier, later]);
      if (failChildClose) {
        expect(previous).toEqual({
          error: expect.stringContaining("Child provider session failed to close"),
        });
        expect(archive).toEqual(previous);
        return;
      }
      const stored = await second.fetchAgent({ agentId: agent.id });
      expect(archive).toEqual({ archivedAt: expect.any(String) });
      expect(archive).toEqual({ archivedAt: stored?.agent.archivedAt });
      expect(previous).toEqual(closeOnly ? null : archive);
      expect(interruptions).toBe(running ? 1 : 0);
      expect(closeCount).toBe(1);
    } finally {
      finishTurn.resolve();
      releaseClose.resolve();
      await Promise.all(clients.map((client) => client.close()));
      await daemon?.close();
      rmSync(cwd, { force: true, recursive: true });
    }
  },
);

test("a non-forced archive refuses a run that started after the status check", async () => {
  const artifactRoot = path.resolve(".artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const cwd = mkdtempSync(path.join(artifactRoot, "archive-refuse-running-"));
  const turnStarted = Promise.withResolvers<void>();
  const finishTurn = Promise.withResolvers<void>();
  let interruptions = 0;
  const provider = createTestAgentClient("codex", {
    async beforeTurnComplete() {
      turnStarted.resolve();
      await finishTurn.promise;
    },
    onInterrupt() {
      interruptions += 1;
      finishTurn.resolve();
    },
  });
  let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  const clients: DaemonClient[] = [];
  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: path.join(cwd, "home"),
      workDir: path.join(cwd, "static"),
      pluginsEnabled: false,
      agentClients: { codex: provider },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    clients.push(client);
    await client.connect();
    const agent = await client.createAgent({ config: { provider: "codex", cwd } });

    // The CLI's running check sees an idle agent, so it sends the archive request.
    const statusCheck = await client.fetchAgent({ agentId: agent.id });
    expect(statusCheck?.agent.status).not.toBe("running");

    // A turn starts before the archive request reaches the daemon.
    await client.sendMessage(agent.id, "Start a turn");
    await turnStarted.promise;

    let archiveError: unknown;
    try {
      await client.archiveAgent(agent.id, { refuseIfRunning: true });
    } catch (error) {
      archiveError = error;
    }
    expect(archiveError).toBeInstanceOf(Error);
    expect(String(archiveError)).toContain("currently running");
    expect(interruptions).toBe(0);

    const afterRefusal = await client.fetchAgent({ agentId: agent.id });
    expect(afterRefusal?.agent.archivedAt ?? null).toBeNull();
    expect(afterRefusal?.agent.status).toBe("running");

    finishTurn.resolve();
    const settled = await client.waitForFinish(agent.id, 15000);
    expect(settled.status).toBe("idle");

    const archived = await client.archiveAgent(agent.id);
    expect(archived.archivedAt).toBeTruthy();
  } finally {
    finishTurn.resolve();
    await Promise.all(clients.map((client) => client.close()));
    await daemon?.close();
    rmSync(cwd, { force: true, recursive: true });
  }
});

test("the daemon advertises archiveAgentRefuseIfRunning in server_info", async () => {
  const artifactRoot = path.resolve(".artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const cwd = mkdtempSync(path.join(artifactRoot, "archive-refuse-feature-"));
  let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  const clients: DaemonClient[] = [];
  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: path.join(cwd, "home"),
      workDir: path.join(cwd, "static"),
      pluginsEnabled: false,
      agentClients: { codex: createTestAgentClient("codex") },
    });
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    clients.push(client);
    await client.connect();
    expect(client.getLastServerInfoMessage()?.features?.archiveAgentRefuseIfRunning).toBe(true);
  } finally {
    await Promise.all(clients.map((client) => client.close()));
    await daemon?.close();
    rmSync(cwd, { force: true, recursive: true });
  }
});
