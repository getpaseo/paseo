import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { expect, test } from "vitest";

import { createTestLogger } from "../../../test-utils/test-logger.js";
import { AgentManager, type AgentManagerEvent } from "../agent-manager.js";
import type {
  AgentClient,
  AgentLaunchContext,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "../agent-sdk-types.js";
import { CodexAppServerAgentClient, CodexAppServerAgentSession } from "./codex-app-server-agent.js";
import {
  createFakeCodexAppServer,
  type FakeCodexAppServer,
} from "./codex/test-utils/fake-app-server.js";

const logger = createTestLogger();
const unexpectedExitMessage = [
  "Codex stopped unexpectedly.",
  "Check any interrupted commands, then send a message to continue.",
  "Technical details are in the host's daemon log.",
].join("\n\n");

interface PendingPlanLifecycle {
  close(): Promise<void>;
  crashDuringActiveTurn(): Promise<void>;
  expectCanceledPlan(): void;
}

async function withPendingPlan(
  runScenario: (plan: PendingPlanLifecycle) => Promise<void>,
): Promise<void> {
  const workdir = mkdtempSync(join(tmpdir(), "codex-plan-cancel-"));
  const appServer = createFakeCodexAppServer();
  const client = new ProcessExitCodexClient([appServer]);
  const session = await client.createSession({
    provider: "codex",
    cwd: workdir,
    modeId: "auto",
    model: "gpt-5.4",
    providerOptions: { plan_mode: true },
  });
  const events: AgentStreamEvent[] = [];
  session.subscribe((event) => events.push(event));
  try {
    const run = session.run("make a plan");
    await appServer.waitForTurnStart();
    appServer.startsTurn({ threadId: "thread-1", turnId: "plan-turn" });
    appServer.updatesPlan({ threadId: "thread-1", steps: ["Inspect README"] });
    appServer.completeTurn();
    await run;
    const proposal = events.find(
      (event) =>
        event.type === "timeline" &&
        event.item.type === "tool_call" &&
        event.item.name === "plan_approval",
    );
    expect(proposal).toBeDefined();
    const [request] = session.getPendingPermissions?.() ?? [];
    expect(request).toBeDefined();
    await runScenario({
      close: () => session.close(),
      async crashDuringActiveTurn() {
        appServer.startsTurn({ threadId: "thread-1", turnId: "autonomous-turn" });
        await expect
          .poll(() => events.filter((event) => event.type === "turn_started").length)
          .toBe(2);
        appServer.child.emit("exit", 17, null);
        await expect.poll(() => events.some((event) => event.type === "turn_failed")).toBe(true);
      },
      expectCanceledPlan() {
        expect(session.getPendingPermissions?.()).toEqual([]);
        expect(events).toContainEqual({
          ...proposal,
          item: expect.objectContaining({
            type: "tool_call",
            name: "plan_approval",
            callId: request?.id,
            status: "canceled",
            detail: { type: "plan", text: "- Inspect README" },
          }),
        });
      },
    });
  } finally {
    await session.close();
    rmSync(workdir, { recursive: true, force: true });
  }
}

test("closing a session retains a canceled pending plan", async () => {
  await withPendingPlan(async (plan) => {
    await plan.close();
    plan.expectCanceledPlan();
  });
});

test("an active provider crash retains a canceled pending plan", async () => {
  await withPendingPlan(async (plan) => {
    await plan.crashDuringActiveTurn();
    plan.expectCanceledPlan();
  });
});

function spawnFromQueue(servers: FakeCodexAppServer[]) {
  return async () => {
    const server = servers.shift();
    if (!server) {
      throw new Error("No fake Codex app-server available");
    }
    return server.child;
  };
}

class ProcessExitCodexClient extends CodexAppServerAgentClient implements AgentClient {
  constructor(
    private readonly appServers: FakeCodexAppServer[],
    private readonly sessionLogger = logger,
  ) {
    super(sessionLogger);
  }

  override async isAvailable(): Promise<boolean> {
    return true;
  }

  override async createSession(
    config: AgentSessionConfig,
    launchContext?: AgentLaunchContext,
  ): Promise<AgentSession> {
    const session = new CodexAppServerAgentSession(
      config,
      null,
      this.sessionLogger,
      spawnFromQueue(this.appServers),
      {},
      false,
      false,
      false,
      launchContext?.agentId,
    );
    await session.connect();
    return session;
  }
}

test("unexpected Codex app-server exit fails the active run and agent", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-exit-"));
  const appServer = createFakeCodexAppServer();
  const manager = new AgentManager({
    clients: { codex: new ProcessExitCodexClient([appServer]) },
    logger,
  });
  const events: AgentManagerEvent[] = [];
  const unsubscribe = manager.subscribe((event) => events.push(event), { replayState: false });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;
    const run = manager.runAgent(agent.id, "keep working");
    const turnStart = await appServer.waitForTurnStart();
    appServer.startsTurn({ threadId: String(turnStart.threadId), turnId: "native-turn-1" });
    await manager.waitForAgentRunStart(agent.id);

    appServer.child.stderr.write("provider crashed");
    appServer.child.emit("exit", 17, null);
    appServer.child.emit("exit", 17, null);

    await expect(run).rejects.toThrow(unexpectedExitMessage);
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("error");
    expect(manager.getAgent(agent.id)?.lastError).toBe(unexpectedExitMessage);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "agent_stream",
        agentId: agent.id,
        event: expect.objectContaining({
          type: "turn_failed",
          error: unexpectedExitMessage,
        }),
      }),
    );
    expect(
      events.filter((event) => event.type === "agent_stream" && event.event.type === "turn_failed"),
    ).toHaveLength(1);
  } finally {
    if (agentId && manager.getAgent(agentId)) {
      await manager.closeAgent(agentId);
    }
    unsubscribe();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("replacement self-heals when Codex reports that the tracked turn is already idle", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-already-idle-replace-"));
  const appServer = createFakeCodexAppServer({
    "turn/interrupt": () => ({
      __jsonRpcError: { code: -32600, message: "no active turn to interrupt" },
    }),
  });
  const manager = new AgentManager({
    clients: { codex: new ProcessExitCodexClient([appServer]) },
    logger,
  });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;
    const firstRun = manager.runAgent(agent.id, "keep working");
    const firstTurnStart = await appServer.waitForTurnStart();
    appServer.startsTurn({
      threadId: String(firstTurnStart.threadId),
      turnId: "native-turn-already-idle",
    });
    await manager.waitForAgentRunStart(agent.id);

    const replacementStream = await manager.replaceAgentRun(agent.id, "replacement prompt");
    const replacementEvents = (async () => {
      const events = [];
      for await (const event of replacementStream) {
        events.push(event);
      }
      return events;
    })();

    await expect
      .poll(() => appServer.requests().filter((message) => message.method === "turn/start").length)
      .toBe(2);
    appServer.startsTurn({ threadId: "thread-1", turnId: "native-turn-replacement" });
    appServer.completeTurn({ threadId: "thread-1" });

    await expect(firstRun).resolves.toMatchObject({ canceled: true });
    await expect(replacementEvents).resolves.toContainEqual(
      expect.objectContaining({ type: "turn_completed" }),
    );
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    if (agentId && manager.getAgent(agentId)) {
      await manager.closeAgent(agentId);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("intentional agent close stays clean while a Codex turn is active", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-close-"));
  const appServer = createFakeCodexAppServer();
  const manager = new AgentManager({
    clients: { codex: new ProcessExitCodexClient([appServer]) },
    logger,
  });
  const events: AgentManagerEvent[] = [];
  const unsubscribe = manager.subscribe((event) => events.push(event), { replayState: false });

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );
    const run = manager.streamAgent(agent.id, "keep working");
    const drainRun = (async () => {
      const runEvents = [];
      for await (const event of run) {
        runEvents.push(event);
      }
      return runEvents;
    })();
    const turnStart = await appServer.waitForTurnStart();
    appServer.startsTurn({ threadId: String(turnStart.threadId), turnId: "native-turn-1" });
    await manager.waitForAgentRunStart(agent.id);

    await manager.closeAgent(agent.id);

    await expect(drainRun).resolves.toContainEqual(
      expect.objectContaining({ type: "turn_canceled", reason: "agent closed" }),
    );
    expect(
      events.filter((event) => event.type === "agent_stream" && event.event.type === "turn_failed"),
    ).toHaveLength(0);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: "agent_state",
        agent: expect.objectContaining({ id: agent.id, lifecycle: "closed" }),
      }),
    );
  } finally {
    unsubscribe();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle Codex app-server exit reconnects without publishing a failed turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-idle-exit-"));
  const exitedAppServer = createFakeCodexAppServer();
  const replacementAppServer = createFakeCodexAppServer();
  const manager = new AgentManager({
    clients: {
      codex: new ProcessExitCodexClient([exitedAppServer, replacementAppServer]),
    },
    logger,
  });
  const events: AgentManagerEvent[] = [];
  const unsubscribe = manager.subscribe((event) => events.push(event), { replayState: false });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;

    exitedAppServer.child.emit("exit", 17, null);

    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(
      events.filter((event) => event.type === "agent_stream" && event.event.type === "turn_failed"),
    ).toHaveLength(0);

    const run = manager.runAgent(agent.id, "continue after reconnect");
    const turnStart = await replacementAppServer.waitForTurnStart();
    replacementAppServer.startsTurn({
      threadId: String(turnStart.threadId),
      turnId: "native-turn-2",
    });
    replacementAppServer.completeTurn({ threadId: String(turnStart.threadId) });

    await expect(run).resolves.toMatchObject({ sessionId: "thread-1" });
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    if (agentId && manager.getAgent(agentId)) {
      await manager.closeAgent(agentId);
    }
    unsubscribe();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("failed reconnect preserves manager events for a later successful run", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-reconnect-failure-"));
  const exitedAppServer = createFakeCodexAppServer();
  const failedReconnect = createFakeCodexAppServer({
    initialize: async () => {
      throw new Error("reconnect failed");
    },
  });
  const successfulReconnect = createFakeCodexAppServer();
  const manager = new AgentManager({
    clients: {
      codex: new ProcessExitCodexClient([exitedAppServer, failedReconnect, successfulReconnect]),
    },
    logger,
  });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;
    exitedAppServer.child.emit("exit", 17, null);

    await expect(manager.runAgent(agent.id, "first reconnect")).rejects.toThrow("reconnect failed");

    const run = manager.runAgent(agent.id, "second reconnect");
    const turnStart = await successfulReconnect.waitForTurnStart();
    successfulReconnect.startsTurn({
      threadId: String(turnStart.threadId),
      turnId: "native-turn-3",
    });
    successfulReconnect.completeTurn({ threadId: String(turnStart.threadId) });

    await expect(run).resolves.toMatchObject({ sessionId: "thread-1" });
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    if (agentId && manager.getAgent(agentId)) {
      await manager.closeAgent(agentId);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("unexpected exit fails an autonomous Codex turn", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-autonomous-exit-"));
  const appServer = createFakeCodexAppServer();
  const logs: unknown[] = [];
  const sessionLogger = pino({ level: "error" }, { write: (line) => logs.push(JSON.parse(line)) });
  const manager = new AgentManager({
    clients: { codex: new ProcessExitCodexClient([appServer], sessionLogger) },
    logger,
  });
  const events: AgentManagerEvent[] = [];
  const unsubscribe = manager.subscribe((event) => events.push(event), { replayState: false });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;
    appServer.startsTurn({ threadId: "thread-1", turnId: "autonomous-turn" });
    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("running");

    appServer.child.stderr.write("autonomous provider crashed");
    appServer.child.emit("exit", 23, null);

    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("error");
    expect(manager.getAgent(agent.id)?.lastError).toBe(unexpectedExitMessage);
    expect(logs).toContainEqual(
      expect.objectContaining({
        msg: "Codex app-server terminated unexpectedly",
        agentId: agent.id,
        sessionId: "thread-1",
        turnId: "autonomous-turn",
        code: 23,
        signal: null,
        stderr: "autonomous provider crashed",
      }),
    );
    expect(
      events.filter((event) => event.type === "agent_stream" && event.event.type === "turn_failed"),
    ).toHaveLength(1);
  } finally {
    if (agentId && manager.getAgent(agentId)) {
      await manager.closeAgent(agentId);
    }
    unsubscribe();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("provider permissions do not survive an unexpected exit and reconnect", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-permission-exit-"));
  const exitedAppServer = createFakeCodexAppServer();
  const replacementAppServer = createFakeCodexAppServer();
  const manager = new AgentManager({
    clients: {
      codex: new ProcessExitCodexClient([exitedAppServer, replacementAppServer]),
    },
    logger,
  });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent(
      { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;

    const failedRun = manager.runAgent(agent.id, "run a command");
    const failedTurnStart = await exitedAppServer.waitForTurnStart();
    const failedThreadId = String(failedTurnStart.threadId);
    exitedAppServer.startsTurn({ threadId: failedThreadId, turnId: "native-turn-1" });
    exitedAppServer.requestCommandApproval({
      itemId: "stale-command",
      threadId: failedThreadId,
      turnId: "native-turn-1",
      command: "git status",
      cwd: workdir,
      reason: "confirm command",
    });
    await expect
      .poll(() => manager.getPendingPermissions(agent.id).map((request) => request.id))
      .toEqual(["permission-stale-command"]);

    exitedAppServer.child.emit("exit", 17, null);

    await expect(failedRun).rejects.toThrow(unexpectedExitMessage);
    expect(manager.getPendingPermissions(agent.id)).toEqual([]);

    const recoveredRun = manager.runAgent(agent.id, "continue after reconnect");
    const recoveredTurnStart = await replacementAppServer.waitForTurnStart();
    const recoveredThreadId = String(recoveredTurnStart.threadId);
    replacementAppServer.startsTurn({
      threadId: recoveredThreadId,
      turnId: "native-turn-2",
    });
    replacementAppServer.requestCommandApproval({
      itemId: "new-command",
      threadId: recoveredThreadId,
      turnId: "native-turn-2",
      command: "git diff",
      cwd: workdir,
      reason: "confirm command",
    });
    await expect
      .poll(() => manager.getPendingPermissions(agent.id).map((request) => request.id))
      .toEqual(["permission-new-command"]);

    await manager.respondToPermission(agent.id, "permission-new-command", {
      behavior: "allow",
    });

    expect(manager.getPendingPermissions(agent.id)).toEqual([]);
    replacementAppServer.completeTurn({ threadId: recoveredThreadId });
    await expect(recoveredRun).resolves.toMatchObject({ sessionId: "thread-1" });
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    if (agentId && manager.getAgent(agentId)) {
      await manager.closeAgent(agentId);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("idle provider exit preserves a synthetic plan approval across reconnect", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-plan-exit-"));
  const exitedAppServer = createFakeCodexAppServer();
  const replacementAppServer = createFakeCodexAppServer();
  const manager = new AgentManager({
    clients: {
      codex: new ProcessExitCodexClient([exitedAppServer, replacementAppServer]),
    },
    logger,
  });
  let agentId: string | null = null;

  try {
    const agent = await manager.createAgent(
      {
        provider: "codex",
        cwd: workdir,
        modeId: "auto",
        model: "gpt-5.4",
        providerOptions: { plan_mode: true },
      },
      undefined,
      { workspaceId: undefined },
    );
    agentId = agent.id;

    const planRun = manager.runAgent(agent.id, "make a plan");
    const planTurnStart = await exitedAppServer.waitForTurnStart();
    const planThreadId = String(planTurnStart.threadId);
    exitedAppServer.startsTurn({ threadId: planThreadId, turnId: "plan-turn" });
    exitedAppServer.updatesPlan({
      threadId: planThreadId,
      steps: ["Inspect the provider lifecycle", "Implement the fix"],
    });
    exitedAppServer.completeTurn({ threadId: planThreadId });
    await expect(planRun).resolves.toMatchObject({ sessionId: "thread-1" });
    const [planApproval] = manager.getPendingPermissions(agent.id);
    expect(planApproval).toMatchObject({
      name: "CodexPlanApproval",
      kind: "plan",
    });

    exitedAppServer.child.emit("exit", 17, null);

    await expect.poll(() => manager.getAgent(agent.id)?.lifecycle).toBe("idle");
    expect(manager.getPendingPermissions(agent.id)).toEqual([planApproval]);
    const approval = await manager.respondToPermission(agent.id, planApproval!.id, {
      behavior: "allow",
      selectedActionId: "implement",
    });
    expect(approval).toMatchObject({
      followUpPrompt: expect.stringContaining("Implement the fix"),
    });

    const implementationRun = manager.runAgent(agent.id, approval!.followUpPrompt!);
    const implementationTurnStart = await replacementAppServer.waitForTurnStart();
    const implementationThreadId = String(implementationTurnStart.threadId);
    replacementAppServer.startsTurn({
      threadId: implementationThreadId,
      turnId: "implementation-turn",
    });
    replacementAppServer.completeTurn({ threadId: implementationThreadId });
    await expect(implementationRun).resolves.toMatchObject({ sessionId: "thread-1" });
    expect(manager.getAgent(agent.id)?.lifecycle).toBe("idle");
  } finally {
    if (agentId && manager.getAgent(agentId)) {
      await manager.closeAgent(agentId);
    }
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("concurrent session APIs share one reconnect after an idle provider exit", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-concurrent-reconnect-"));
  const appServers = [
    createFakeCodexAppServer(),
    createFakeCodexAppServer(),
    createFakeCodexAppServer(),
  ];
  let spawnCount = 0;
  let markReconnectStarted!: () => void;
  const reconnectStarted = new Promise<void>((resolve) => {
    markReconnectStarted = resolve;
  });
  let releaseReconnect: (() => void) | undefined;
  const reconnectGate = new Promise<void>((resolve) => {
    releaseReconnect = resolve;
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
    null,
    logger,
    async () => {
      const appServer = appServers[spawnCount];
      if (!appServer) {
        throw new Error("No fake Codex app-server available");
      }
      spawnCount += 1;
      if (spawnCount > 1) {
        markReconnectStarted();
        await reconnectGate;
      }
      return appServer.child;
    },
  );

  try {
    await session.connect();
    appServers[0]!.child.emit("exit", 17, null);

    const runtimeInfo = session.getRuntimeInfo();
    const turnStart = session.startTurn("continue after reconnect");
    await reconnectStarted;
    const reconnectSpawnCount = spawnCount - 1;
    releaseReconnect?.();

    await expect(runtimeInfo).resolves.toMatchObject({ provider: "codex" });
    await expect(turnStart).resolves.toMatchObject({ turnId: expect.any(String) });
    expect(reconnectSpawnCount).toBe(1);
    expect(spawnCount).toBe(2);
  } finally {
    releaseReconnect?.();
    await session.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("session close disposes a provider that arrives from an in-flight reconnect", async () => {
  const workdir = mkdtempSync(join(tmpdir(), "codex-process-close-reconnect-"));
  const initialAppServer = createFakeCodexAppServer();
  const lateAppServer = createFakeCodexAppServer();
  let spawnCount = 0;
  let markReconnectSpawned: (() => void) | undefined;
  const reconnectSpawned = new Promise<void>((resolve) => {
    markReconnectSpawned = resolve;
  });
  let releaseReconnect: (() => void) | undefined;
  const reconnectGate = new Promise<void>((resolve) => {
    releaseReconnect = resolve;
  });
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
    null,
    logger,
    async () => {
      spawnCount += 1;
      if (spawnCount === 1) {
        return initialAppServer.child;
      }
      markReconnectSpawned?.();
      await reconnectGate;
      return lateAppServer.child;
    },
  );
  const events: AgentManagerEvent[] = [];
  session.subscribe((event) => {
    events.push({ type: "agent_stream", agentId: "test-agent", event });
  });
  const lateExit = new Promise<void>((resolve) => {
    lateAppServer.child.once("exit", () => resolve());
  });

  try {
    await session.connect();
    initialAppServer.child.emit("exit", 17, null);

    const turnStart = session.startTurn("continue after reconnect");
    await reconnectSpawned;
    await session.close();
    releaseReconnect?.();

    await expect(turnStart).rejects.toThrow("Codex app-server session is closed");
    await expect(lateExit).resolves.toBeUndefined();
    expect(events.filter((event) => event.event.type === "turn_failed")).toHaveLength(0);

    await expect(session.connect()).rejects.toThrow("Codex app-server session is closed");
    expect(spawnCount).toBe(2);
  } finally {
    releaseReconnect?.();
    await session.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});

test("a prompt prepared across a Codex exit cannot start on a reconnecting client", async () => {
  async function completeNextTurn(server: FakeCodexAppServer) {
    const start = await server.waitForTurnStart();
    const threadId = String(start.threadId);
    server.startsTurn({ threadId, turnId: "fake-turn-1" });
    server.completeTurn({ threadId });
  }

  const workdir = mkdtempSync(join(tmpdir(), "codex-reconnect-"));
  const original = createFakeCodexAppServer();
  const models = Promise.withResolvers<void>();
  const replacement = createFakeCodexAppServer({
    "model/list": async () => {
      await models.promise;
      throw new Error("reconnect failed");
    },
  });
  const recovered = createFakeCodexAppServer();
  const servers = [original, replacement, recovered];
  const preparing = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const session = new CodexAppServerAgentSession(
    { provider: "codex", cwd: workdir, modeId: "auto", model: "gpt-5.4" },
    null,
    logger,
    spawnFromQueue(servers),
    {
      async resolveSlashCommandInvocation(prompt) {
        if (typeof prompt !== "string") {
          preparing.resolve();
          await resume.promise;
        }
        return null;
      },
    },
  );
  try {
    const initial = session.run("hello");
    await completeNextTurn(original);
    await initial;

    const start = session.startTurn([{ type: "image", mimeType: "image/png", data: "YWJj" }]);
    await preparing.promise;
    original.child.emit("exit", 17, null);
    const commands = expect(session.listCommands()).rejects.toThrow("reconnect failed");
    await replacement.waitForRequest("model/list");
    resume.resolve();
    const [outcome] = await Promise.allSettled([start]);
    models.resolve();
    await commands;
    expect(outcome.status).toBe("rejected");
    expect(replacement.requests()).not.toContainEqual(
      expect.objectContaining({ method: "turn/start" }),
    );

    const retry = session.run("retry");
    await completeNextTurn(recovered);
    await retry;
  } finally {
    models.resolve();
    await session.close();
    rmSync(workdir, { recursive: true, force: true });
  }
});
