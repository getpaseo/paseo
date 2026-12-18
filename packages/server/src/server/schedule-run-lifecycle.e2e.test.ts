import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { sep } from "node:path";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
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

type AgentUpdateMessage = Extract<SessionOutboundMessage, { type: "agent_update" }>;
type WorkspaceUpdateMessage = Extract<SessionOutboundMessage, { type: "workspace_update" }>;
type ScheduleCreateOptions = Parameters<DaemonClient["scheduleCreate"]>[0];
type ScheduleSummary = NonNullable<Awaited<ReturnType<DaemonClient["scheduleCreate"]>>["schedule"]>;
type ScheduleWithRuns = NonNullable<
  Awaited<ReturnType<DaemonClient["scheduleRunOnce"]>>["schedule"]
>;

let ctx: DaemonTestContext;
const tempRoots: string[] = [];

beforeEach(async () => {
  ctx = await createDaemonTestContext();
});

afterEach(async () => {
  await ctx.cleanup();
  for (const tempRoot of tempRoots.splice(0)) {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createGitRepo(): string {
  const tempRoot = makeTempDir("schedule-run-worktree-");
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
  return repoDir;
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
  const cwd = makeTempDir("schedule-run-local-");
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
  const cwd = makeTempDir("schedule-run-archive-");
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

const SLOW_RUN_MS = 8_000;

async function createSlowDaemonContext(): Promise<DaemonTestContext> {
  return createDaemonTestContext({
    agentClients: createTestAgentClients({
      beforeTurnComplete: async () => {
        await delay(SLOW_RUN_MS);
      },
    }),
  });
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
  const slow = await createSlowDaemonContext();
  try {
    const cwd = makeTempDir("schedule-run-start-");
    const slowSchedule = await createLocalSchedule(slow.client, cwd);

    // The reported symptom on the existing operation: the daemon replies only after the
    // run finishes, so a bounded caller gives up while the run keeps going.
    await expect(
      slow.client.scheduleRunOnce({ id: slowSchedule.id, timeout: 400 }),
    ).rejects.toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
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
        throw new Error(`${typeof code === "string" ? code : "schedule/start failed"}: ${message}`);
      });
    expect(started.error).toBeNull();
    expect(started.scheduleId).toBe(startedSchedule.id);
    expect(started.runId).toBeTruthy();
    const duringRun = await slow.client.scheduleLogs({ id: startedSchedule.id });
    expect(duringRun.runs.find((run) => run.id === started.runId)?.status).toBe("running");

    // A retry cannot begin a second run for the same schedule.
    await expect(slow.client.scheduleStart({ id: startedSchedule.id })).rejects.toThrow(
      "already running",
    );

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
    await slow.cleanup();
  }
});

test("run-once still replies only after the run finishes", async () => {
  const slow = await createSlowDaemonContext();
  try {
    const cwd = makeTempDir("schedule-run-once-wait-");
    const schedule = await createLocalSchedule(slow.client, cwd);
    const response = await slow.client.scheduleRunOnce({ id: schedule.id });
    const run = response.schedule?.runs[0];
    expect(run?.status).toBe("succeeded");
    expect(run?.endedAt).not.toBeNull();
    expect(run?.agentId).toBeTruthy();
  } finally {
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
