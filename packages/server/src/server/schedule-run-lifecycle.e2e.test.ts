import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, writeFileSync } from "node:fs";
import { sep } from "node:path";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";

import { getFullAccessConfig } from "./daemon-e2e/agent-configs.js";
import {
  createDaemonTestContext,
  type DaemonClient,
  type DaemonTestContext,
} from "./test-utils/index.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import type { SessionOutboundMessage } from "./messages.js";
import { getPaseoWorktreesRoot } from "../utils/worktree.js";
import { createTempDirSync } from "../test-utils/temp-dir.js";
import { runPaseoCli } from "./test-utils/cli.js";

type AgentUpdateMessage = Extract<SessionOutboundMessage, { type: "agent_update" }>;
type WorkspaceUpdateMessage = Extract<SessionOutboundMessage, { type: "workspace_update" }>;
type ScheduleCreateOptions = Parameters<DaemonClient["scheduleCreate"]>[0];
type ScheduleSummary = NonNullable<Awaited<ReturnType<DaemonClient["scheduleCreate"]>>["schedule"]>;
type ScheduleWithRuns = NonNullable<
  Awaited<ReturnType<DaemonClient["scheduleRunOnce"]>>["schedule"]
>;

let ctx: DaemonTestContext;

beforeEach(async () => {
  ctx = await createDaemonTestContext();
});

afterEach(async () => {
  await ctx.cleanup();
});

test.each(["0", "2.5"])(
  "CLI heartbeat rejects max-runs %j without saving a schedule",
  async (maxRuns) => {
    const agent = await ctx.client.createAgent({
      ...getFullAccessConfig("codex"),
      cwd: createTempDirSync("heartbeat-cli-"),
    });
    const result = await runPaseoCli({
      daemon: ctx.daemon,
      agentId: agent.id,
      args: [
        "heartbeat",
        "create",
        "Check",
        "--cron",
        "0 0 1 1 *",
        "--max-runs",
        maxRuns,
        "--json",
      ],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stderr).error.code).toBe("HEARTBEAT_CREATE_FAILED");
    expect(result.stderr).toContain("--max-runs must be a positive integer");
    expect((await ctx.client.scheduleList()).schedules).toEqual([]);
  },
);

test("CLI agent logs rejects fractional tail counts", async () => {
  const agent = await ctx.client.createAgent({
    ...getFullAccessConfig("codex"),
    cwd: createTempDirSync("logs-cli-"),
  });
  const result = await runPaseoCli({
    daemon: ctx.daemon,
    args: ["agent", "logs", agent.id, "--tail", "2.5"],
  });
  expect(result.exitCode, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("Invalid --tail");
});

test.each([
  "3.0",
  "1e2",
  "4503599627370496.5",
  "1.0000000000000001",
  "2.5",
  "2runs",
  "9007199254740993",
  "0",
  "-1",
  "",
])("CLI schedule create rejects max-runs %j without saving a schedule", async (maxRuns) => {
  const cwd = createTempDirSync("schedule-cli-integer-");
  const result = await runPaseoCli({
    daemon: ctx.daemon,
    args: [
      "schedule",
      "create",
      "Integer limit",
      "--cron",
      "0 0 1 1 *",
      "--provider",
      "claude",
      "--cwd",
      cwd,
      "--max-runs",
      maxRuns,
      "--json",
    ],
  });
  expect(result.exitCode, result.stdout + result.stderr).toBe(1);
  expect(JSON.parse(result.stderr)).toEqual({
    error: { code: "INVALID_INTEGER", message: "--max-runs must be a positive integer" },
  });
  expect((await ctx.client.scheduleList()).schedules).toEqual([]);
});

test.each(["2.5", "2runs", "4503599627370496.5"])(
  "CLI schedule update rejects max-runs %j without changing the schedule",
  async (maxRuns) => {
    const cwd = createTempDirSync("schedule-cli-update-integer-");
    const schedule = await createNewAgentSchedule({
      prompt: "Original prompt",
      cadence: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
      target: { type: "new-agent", config: { provider: "claude", cwd } },
      maxRuns: 3,
      runOnCreate: false,
    });
    const before = await ctx.client.scheduleInspect({ id: schedule.id });
    const result = await runPaseoCli({
      daemon: ctx.daemon,
      args: [
        "schedule",
        "update",
        schedule.id,
        "--prompt",
        "Should not apply",
        "--max-runs",
        maxRuns,
        "--json",
      ],
    });
    expect(result.exitCode, result.stdout + result.stderr).toBe(1);
    expect(JSON.parse(result.stderr)).toEqual({
      error: { code: "INVALID_INTEGER", message: "--max-runs must be a positive integer" },
    });
    const after = await ctx.client.scheduleInspect({ id: schedule.id });
    expect(after.error).toBeNull();
    expect(after.schedule).toEqual(before.schedule);
  },
);

test.each([
  { limitArgs: [], maxRuns: null },
  { limitArgs: ["--max-runs", "3"], maxRuns: 3 },
])(
  "CLI schedule create stores max-runs $maxRuns from $limitArgs",
  async ({ limitArgs, maxRuns }) => {
    const cwd = createTempDirSync("schedule-cli-valid-integer-");
    const result = await runPaseoCli({
      daemon: ctx.daemon,
      args: [
        "schedule",
        "create",
        "Integer limit",
        "--cron",
        "0 0 1 1 *",
        "--provider",
        "claude",
        "--cwd",
        cwd,
        ...limitArgs,
        "--json",
      ],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect((await ctx.client.scheduleList()).schedules).toEqual([
      expect.objectContaining({ maxRuns, prompt: "Integer limit" }),
    ]);
  },
);

test("CLI schedule update preserves, changes, and clears valid run limits", async () => {
  const cwd = createTempDirSync("schedule-cli-valid-update-");
  const schedule = await createNewAgentSchedule({
    prompt: "Original prompt",
    cadence: { type: "cron", expression: "0 0 1 1 *", timezone: "UTC" },
    target: { type: "new-agent", config: { provider: "claude", cwd } },
    maxRuns: 3,
    runOnCreate: false,
  });
  for (const { args, maxRuns } of [
    { args: ["--name", "Renamed"], maxRuns: 3 },
    { args: ["--max-runs", "5"], maxRuns: 5 },
    { args: ["--no-max-runs"], maxRuns: null },
  ]) {
    const result = await runPaseoCli({
      daemon: ctx.daemon,
      args: ["schedule", "update", schedule.id, ...args, "--json"],
    });
    expect(result.exitCode, result.stderr).toBe(0);
    expect((await ctx.client.scheduleInspect({ id: schedule.id })).schedule).toMatchObject({
      maxRuns,
      name: "Renamed",
      prompt: schedule.prompt,
      target: schedule.target,
      cadence: schedule.cadence,
    });
  }
}, 60_000);

function createGitRepo(): string {
  const tempRoot = createTempDirSync("schedule-run-worktree-");
  const repoDir = path.join(tempRoot, "repo");
  execFileSync("git", ["init", "-b", "main", repoDir], { stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@getpaseo.local"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  execFileSync("git", ["config", "user.name", "Paseo Test"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  execFileSync("git", ["add", "README.md"], { cwd: repoDir, stdio: "pipe" });
  execFileSync("git", ["-c", "commit.gpgsign=false", "commit", "-m", "initial"], {
    cwd: repoDir,
    stdio: "pipe",
  });
  // Use Git's canonical root, as worktree creation does, including Windows path aliases.
  return realpathSync(
    execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim(),
  );
}

async function createNewAgentSchedule(options: ScheduleCreateOptions): Promise<ScheduleSummary> {
  const response = await ctx.client.scheduleCreate(options);
  if (response.error || !response.schedule) {
    throw new Error(response.error ?? "schedule/create returned no schedule");
  }
  return response.schedule;
}

async function runScheduleOnce(scheduleId: string): Promise<ScheduleWithRuns> {
  const response = await ctx.client.scheduleRunOnce({ id: scheduleId });
  if (response.error || !response.schedule) {
    throw new Error(response.error ?? "schedule/run-once returned no schedule");
  }
  return response.schedule;
}

async function updateSchedule(
  options: Parameters<DaemonClient["scheduleUpdate"]>[0],
): Promise<ScheduleWithRuns> {
  const response = await ctx.client.scheduleUpdate(options);
  if (response.error || !response.schedule) {
    throw new Error(response.error ?? "schedule/update returned no schedule");
  }
  return response.schedule;
}

function requireCompletedAgentId(schedule: ScheduleWithRuns): string {
  const run = schedule.runs[0];
  if (!run || run.status !== "succeeded" || !run.agentId) {
    throw new Error(
      `Expected one succeeded run with an agent id: ${JSON.stringify(schedule.runs)}`,
    );
  }
  return run.agentId;
}

function collectLifecycleUpdates(): {
  agentUpdates: AgentUpdateMessage[];
  workspaceUpdates: WorkspaceUpdateMessage[];
  stop: () => void;
} {
  const agentUpdates: AgentUpdateMessage[] = [];
  const workspaceUpdates: WorkspaceUpdateMessage[] = [];
  const stopAgentUpdates = ctx.client.on("agent_update", (message) => {
    agentUpdates.push(message);
  });
  const stopWorkspaceUpdates = ctx.client.on("workspace_update", (message) => {
    workspaceUpdates.push(message);
  });
  return {
    agentUpdates,
    workspaceUpdates,
    stop: () => {
      stopAgentUpdates();
      stopWorkspaceUpdates();
    },
  };
}

async function waitForAgentUpsert(events: AgentUpdateMessage[], agentId: string): Promise<void> {
  await expect
    .poll(
      () =>
        events.some(
          (message) => message.payload.kind === "upsert" && message.payload.agent.id === agentId,
        ),
      { timeout: 10_000, interval: 100 },
    )
    .toBe(true);
}

async function waitForWorkspaceUpsert(
  events: WorkspaceUpdateMessage[],
  workspaceId: string,
): Promise<void> {
  await expect
    .poll(
      () =>
        events.some(
          (message) =>
            message.payload.kind === "upsert" && message.payload.workspace.id === workspaceId,
        ),
      { timeout: 10_000, interval: 100 },
    )
    .toBe(true);
}

async function waitForWorkspaceRemove(
  events: WorkspaceUpdateMessage[],
  workspaceId: string,
): Promise<void> {
  await expect
    .poll(
      () =>
        events.some(
          (message) => message.payload.kind === "remove" && message.payload.id === workspaceId,
        ),
      { timeout: 10_000, interval: 100 },
    )
    .toBe(true);
}

function workspaceWasRemoved(events: WorkspaceUpdateMessage[], workspaceId: string): boolean {
  return events.some(
    (message) => message.payload.kind === "remove" && message.payload.id === workspaceId,
  );
}

function requireWorkspaceUpsert(
  events: WorkspaceUpdateMessage[],
  workspaceId: string,
): Extract<WorkspaceUpdateMessage["payload"], { kind: "upsert" }>["workspace"] {
  const message = events.find(
    (event) => event.payload.kind === "upsert" && event.payload.workspace.id === workspaceId,
  );
  if (!message || message.payload.kind !== "upsert") {
    throw new Error(`Expected workspace upsert for ${workspaceId}`);
  }
  return message.payload.workspace;
}

async function activeAgentIds(): Promise<Set<string>> {
  const agents = await ctx.client.fetchAgents({ scope: "active" });
  return new Set(agents.entries.map((entry) => entry.agent.id));
}

async function archivedAgent(agentId: string) {
  const agents = await ctx.client.fetchAgents({ filter: { includeArchived: true } });
  const entry = agents.entries.find((item) => item.agent.id === agentId);
  if (!entry) {
    throw new Error(`Expected archived agent list to contain ${agentId}`);
  }
  return entry.agent;
}

async function activeAgent(agentId: string) {
  const agent = await ctx.client.fetchAgent({ agentId });
  if (!agent) {
    throw new Error(`Expected active agent ${agentId}`);
  }
  return agent.agent;
}

test("archiveOnFinish=false local scheduled run emits upserts and remains active", async () => {
  const cwd = createTempDirSync("schedule-run-local-");
  const schedule = await createNewAgentSchedule({
    prompt: "Say done.",
    cadence: { type: "every", everyMs: 60_000 },
    target: {
      type: "new-agent",
      config: {
        ...getFullAccessConfig("codex"),
        cwd,
        archiveOnFinish: false,
        isolation: "local",
      },
    },
    runOnCreate: false,
  });
  await ctx.client.fetchWorkspaces({ subscribe: {} });
  const events = collectLifecycleUpdates();

  const ran = await runScheduleOnce(schedule.id);
  const agentId = requireCompletedAgentId(ran);
  const agent = await activeAgent(agentId);
  const workspaceId = agent.workspaceId;

  expect(workspaceId).toMatch(/^wks_/);
  await waitForWorkspaceUpsert(events.workspaceUpdates, workspaceId!);
  await waitForAgentUpsert(events.agentUpdates, agentId);
  expect(workspaceWasRemoved(events.workspaceUpdates, workspaceId!)).toBe(false);
  expect(await activeAgentIds()).toContain(agentId);
  expect(
    (await ctx.client.fetchWorkspaces()).entries.find((entry) => entry.id === workspaceId)
      ?.background,
  ).toBe(false);

  events.stop();
});

test("archiveOnFinish=true scheduled run emits a workspace remove", async () => {
  const cwd = createTempDirSync("schedule-run-archive-");
  const schedule = await createNewAgentSchedule({
    prompt: "Say done.",
    cadence: { type: "every", everyMs: 60_000 },
    target: {
      type: "new-agent",
      config: {
        ...getFullAccessConfig("codex"),
        cwd,
        archiveOnFinish: true,
        isolation: "local",
      },
    },
    runOnCreate: false,
  });
  await ctx.client.fetchWorkspaces({
    subscribe: {},
  });
  const events = collectLifecycleUpdates();

  const ran = await runScheduleOnce(schedule.id);
  const agentId = requireCompletedAgentId(ran);
  const agent = await archivedAgent(agentId);
  const workspaceId = agent.workspaceId;

  expect(workspaceId).toMatch(/^wks_/);
  await waitForWorkspaceRemove(events.workspaceUpdates, workspaceId!);

  events.stop();
});

test("a local schedule run in an existing Paseo worktree stays in its project", async () => {
  const repoDir = createGitRepo();
  const source = await ctx.client.createWorkspace({
    source: { kind: "worktree", cwd: repoDir, action: "branch-off" },
  });
  if (source.error || !source.workspace?.workspaceDirectory) {
    throw new Error(source.error ?? "workspace/create returned no workspace directory");
  }
  const { id: sourceWorkspaceId, projectId, workspaceDirectory: cwd } = source.workspace;
  const schedule = await createNewAgentSchedule({
    prompt: "Say done.",
    cadence: { type: "every", everyMs: 60_000 },
    target: {
      type: "new-agent",
      config: { ...getFullAccessConfig("codex"), cwd, isolation: "local" },
    },
    runOnCreate: false,
  });
  await ctx.client.fetchWorkspaces({ subscribe: {} });
  const events = collectLifecycleUpdates();

  try {
    const ran = await runScheduleOnce(schedule.id);
    const agent = await archivedAgent(requireCompletedAgentId(ran));
    const runWorkspaceId = agent.workspaceId!;
    expect(runWorkspaceId).not.toBe(sourceWorkspaceId);
    expect(agent.cwd).toBe(cwd);
    await waitForWorkspaceUpsert(events.workspaceUpdates, runWorkspaceId);
    expect(requireWorkspaceUpsert(events.workspaceUpdates, runWorkspaceId).projectId).toBe(
      projectId,
    );
    await waitForWorkspaceRemove(events.workspaceUpdates, runWorkspaceId);
    expect((await ctx.client.fetchWorkspaces()).entries.map(({ id }) => id)).toContain(
      sourceWorkspaceId,
    );
    expect(existsSync(cwd)).toBe(true);
  } finally {
    events.stop();
  }
});

test("worktree isolation creates a run worktree and archiveOnFinish removes it", async () => {
  const repoDir = createGitRepo();
  const expectedRoot = await getPaseoWorktreesRoot(
    repoDir,
    realpathSync(ctx.daemon.paseoHome),
    ctx.daemon.config.worktreesRoot,
  );
  const schedule = await createNewAgentSchedule({
    prompt: "Say done.",
    cadence: { type: "every", everyMs: 60_000 },
    target: {
      type: "new-agent",
      config: {
        ...getFullAccessConfig("codex"),
        cwd: repoDir,
        archiveOnFinish: true,
        isolation: "worktree",
      },
    },
    runOnCreate: false,
  });
  await ctx.client.fetchWorkspaces({
    subscribe: {},
  });
  const events = collectLifecycleUpdates();

  const ran = await runScheduleOnce(schedule.id);
  const agentId = requireCompletedAgentId(ran);
  const agent = await archivedAgent(agentId);
  const workspace = requireWorkspaceUpsert(events.workspaceUpdates, agent.workspaceId!);

  expect(workspace.workspaceKind).toBe("worktree");
  expect(
    agent.cwd.startsWith(`${expectedRoot}${sep}`),
    `agent cwd ${agent.cwd}; expected root ${expectedRoot}`,
  ).toBe(true);
  expect(agent.cwd).not.toBe(repoDir);
  await waitForWorkspaceRemove(events.workspaceUpdates, agent.workspaceId!);
  await expect.poll(() => existsSync(agent.cwd), { timeout: 10_000, interval: 100 }).toBe(false);
  const worktreeList = execFileSync("git", ["worktree", "list", "--porcelain"], {
    cwd: repoDir,
    encoding: "utf8",
  });
  expect(worktreeList).not.toContain(agent.cwd);

  events.stop();
});

test("update_schedule patches thinking, archive behavior, and isolation for the next run", async () => {
  const repoDir = createGitRepo();
  const expectedRoot = await getPaseoWorktreesRoot(
    repoDir,
    realpathSync(ctx.daemon.paseoHome),
    ctx.daemon.config.worktreesRoot,
  );
  const schedule = await createNewAgentSchedule({
    prompt: "Say done.",
    cadence: { type: "every", everyMs: 60_000 },
    target: {
      type: "new-agent",
      config: {
        ...getFullAccessConfig("codex"),
        cwd: repoDir,
        archiveOnFinish: true,
        isolation: "local",
      },
    },
    runOnCreate: false,
  });

  await updateSchedule({
    id: schedule.id,
    newAgentConfig: {
      thinkingOptionId: "think-hard",
      archiveOnFinish: false,
      isolation: "worktree",
    },
  });

  const ran = await runScheduleOnce(schedule.id);
  const agentId = requireCompletedAgentId(ran);
  const agent = await activeAgent(agentId);

  expect(agent.thinkingOptionId).toBe("think-hard");
  expect(agent.cwd.startsWith(`${expectedRoot}${sep}`)).toBe(true);
  expect(agent.cwd).not.toBe(repoDir);
  expect(await activeAgentIds()).toContain(agentId);
  expect(existsSync(agent.cwd)).toBe(true);
});

interface Deferred {
  promise: Promise<void>;
  resolve: () => void;
}

function createDeferred(): Deferred {
  let resolve: () => void = () => {};
  const promise = new Promise<void>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

interface GatedDaemonContext {
  client: DaemonClient;
  waitForTurn(index: number): Promise<void>;
  release(): void;
  cleanup(): Promise<void>;
}

async function createGatedDaemonContext(): Promise<GatedDaemonContext> {
  const reached = new Map<number, Deferred>();
  const released = createDeferred();
  let turnCount = 0;
  const daemonContext = await createDaemonTestContext({
    agentClients: createTestAgentClients({
      beforeTurnComplete: async () => {
        const turn = turnCount;
        turnCount += 1;
        let signal = reached.get(turn);
        if (!signal) {
          signal = createDeferred();
          reached.set(turn, signal);
        }
        signal.resolve();
        await released.promise;
      },
    }),
  });
  return {
    client: daemonContext.client,
    waitForTurn: (index) => {
      let signal = reached.get(index);
      if (!signal) {
        signal = createDeferred();
        reached.set(index, signal);
      }
      return signal.promise;
    },
    release: () => released.resolve(),
    cleanup: async () => {
      released.resolve();
      await daemonContext.cleanup();
    },
  };
}

async function createLocalSchedule(client: DaemonClient, cwd: string): Promise<ScheduleSummary> {
  const response = await client.scheduleCreate({
    prompt: "Say done.",
    cadence: { type: "every", everyMs: 60_000 },
    target: {
      type: "new-agent",
      config: {
        ...getFullAccessConfig("codex"),
        cwd,
        archiveOnFinish: false,
        isolation: "local",
      },
    },
    runOnCreate: false,
  });
  if (response.error || !response.schedule) {
    throw new Error(response.error ?? "schedule/create returned no schedule");
  }
  return response.schedule;
}

test("schedule start replies with a run id while a slow run is still running", async () => {
  const slow = await createGatedDaemonContext();
  try {
    const cwd = createTempDirSync("schedule-run-start-");
    const slowSchedule = await createLocalSchedule(slow.client, cwd);

    // The reported symptom on the existing operation: the daemon replies only after the
    // run finishes, so a bounded caller gives up while the run keeps going.
    await expect(
      slow.client.scheduleRunOnce({ id: slowSchedule.id, timeout: 400 }),
    ).rejects.toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
    await slow.waitForTurn(0);
    const stillRunning = await slow.client.scheduleLogs({ id: slowSchedule.id });
    expect(stillRunning.runs.at(-1)?.status).toBe("running");

    // The start operation answers with the run id while the run is still in flight.
    expect(slow.client.scheduleStartSupported()).toBe(true);
    const startedSchedule = await createLocalSchedule(slow.client, cwd);
    const started = await slow.client
      .scheduleStart({ id: startedSchedule.id, timeout: 4_000 })
      .catch((error: unknown) => {
        const code = (error as { code?: unknown }).code;
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
          `${typeof code === "string" ? code : "schedule.start.request failed"}: ${message}`,
        );
      });
    expect(started.error).toBeNull();
    expect(started.scheduleId).toBe(startedSchedule.id);
    expect(started.runId).toBeTruthy();
    await slow.waitForTurn(1);
    const duringRun = await slow.client.scheduleLogs({ id: startedSchedule.id });
    expect(duringRun.runs.find((run) => run.id === started.runId)?.status).toBe("running");

    // A retry cannot begin a second run for the same schedule.
    await expect(slow.client.scheduleStart({ id: startedSchedule.id })).rejects.toThrow(
      "already running",
    );

    slow.release();
    await expect
      .poll(
        async () => {
          const logs = await slow.client.scheduleLogs({ id: startedSchedule.id });
          return logs.runs.find((run) => run.id === started.runId)?.status;
        },
        { timeout: 15_000, interval: 100 },
      )
      .toBe("succeeded");
    const inspected = await slow.client.scheduleInspect({ id: startedSchedule.id });
    expect(inspected.schedule?.runs.find((run) => run.id === started.runId)?.status).toBe(
      "succeeded",
    );
  } finally {
    slow.release();
    await slow.cleanup();
  }
});

test("run-once still replies only after the run finishes", async () => {
  const slow = await createGatedDaemonContext();
  try {
    const cwd = createTempDirSync("schedule-run-once-wait-");
    const schedule = await createLocalSchedule(slow.client, cwd);
    const responsePromise = slow.client.scheduleRunOnce({ id: schedule.id });
    await slow.waitForTurn(0);
    slow.release();
    const response = await responsePromise;
    const run = response.schedule?.runs[0];
    expect(run?.status).toBe("succeeded");
    expect(run?.endedAt).not.toBeNull();
    expect(run?.agentId).toBeTruthy();
  } finally {
    slow.release();
    await slow.cleanup();
  }
});

test("archiveOnFinish=true leaves a dirty run worktree active and preserves uncommitted files", async () => {
  const repoDir = createGitRepo();
  const schedule = await createNewAgentSchedule({
    prompt: "Say done.",
    cadence: { type: "every", everyMs: 60_000 },
    target: {
      type: "new-agent",
      config: {
        ...getFullAccessConfig("codex"),
        cwd: repoDir,
        archiveOnFinish: true,
        isolation: "worktree",
      },
    },
    runOnCreate: false,
  });
  await ctx.client.fetchWorkspaces({ subscribe: {} });
  let dirtyFile: string | null = null;
  let runWorkspaceId: string | null = null;
  const unsubscribe = ctx.client.on("workspace_update", (message) => {
    if (
      message.type === "workspace_update" &&
      message.payload.kind === "upsert" &&
      message.payload.workspace.workspaceKind === "worktree" &&
      !dirtyFile
    ) {
      runWorkspaceId = message.payload.workspace.id;
      dirtyFile = path.join(message.payload.workspace.workspaceDirectory, "uncommitted-output.txt");
      writeFileSync(dirtyFile, "keep scheduled work\n");
    }
  });

  try {
    const ran = await runScheduleOnce(schedule.id);
    const agentId = requireCompletedAgentId(ran);
    expect(dirtyFile).not.toBeNull();
    expect(runWorkspaceId).not.toBeNull();
    expect(existsSync(dirtyFile!)).toBe(true);
    expect((await ctx.client.fetchWorkspaces()).entries.map((entry) => entry.id)).toContain(
      runWorkspaceId,
    );
    expect(await activeAgentIds()).toContain(agentId);
  } finally {
    unsubscribe();
  }
});
