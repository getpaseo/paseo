import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type {
  AgentToolContext,
  AgentToolDefinition,
  AgentToolResult,
  PluginHookAgent,
  PluginNotifications,
  PluginTurnOutcome,
} from "@getpaseo/plugin/server";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { StudioProjectStateSchema, type TaskRecord } from "./shared/work-order.js";
import {
  StudioOrchestrator,
  STUDIO_TASK_METADATA_KEY,
  toolsForOpen,
} from "./server/orchestrator.js";
import { StudioTaskStore } from "./server/task-store.js";

const MASTER_ID = "master-agent";
const WORKER_ID = "worker-agent";

interface FakePaseo {
  api: PaseoApi;
  create: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  sendByAgent: Map<string, ReturnType<typeof vi.fn>>;
  cancel: ReturnType<typeof vi.fn>;
  append: ReturnType<typeof vi.fn>;
}

function fakePaseo(): FakePaseo {
  const create = vi.fn(async () => agentHandle(WORKER_ID));
  const send = vi.fn(async () => {});
  const sendByAgent = new Map<string, ReturnType<typeof vi.fn>>();
  const cancel = vi.fn(async () => {});
  const append = vi.fn(async () => ({ seq: 1, epoch: "e1" }));
  const sendFor = (agentId: string) => {
    let fn = sendByAgent.get(agentId);
    if (!fn) {
      fn = vi.fn(async (...args: unknown[]) => send(...args));
      sendByAgent.set(agentId, fn);
    }
    return fn;
  };
  const api = {
    agents: {
      create,
      ref: vi.fn((agentId: string) =>
        agentHandle(agentId, { send: sendFor(agentId), cancel, append }),
      ),
    },
  } as unknown as PaseoApi;
  return { api, create, send, sendByAgent, cancel, append };
}

function agentHandle(
  id: string,
  overrides: {
    send?: FakePaseo["send"];
    cancel?: FakePaseo["cancel"];
    append?: FakePaseo["append"];
  } = {},
) {
  return {
    id,
    current: () => ({ workspaceId: "ws-1" }),
    send: overrides.send ?? (async () => {}),
    timeline: { append: overrides.append ?? (async () => ({ seq: 1, epoch: "e1" })) },
    ...(overrides.cancel ? { cancel: overrides.cancel } : {}),
  };
}

function recordings() {
  const notifications: { title: string; body: string }[] = [];
  const service: PluginNotifications = {
    async send(input) {
      notifications.push({ title: input.title, body: input.body });
      return { status: "sent", notificationId: `n-${notifications.length}` };
    },
  };
  return { notifications, service };
}

function hookAgent(id: string, cwd: string): PluginHookAgent {
  return {
    id,
    workspaceId: "ws-1",
    parentAgentId: null,
    provider: "claude/sonnet",
    cwd,
    title: null,
    background: false,
    metadata: {},
  };
}

function toolContext(cwd: string, agentId = MASTER_ID): AgentToolContext {
  return {
    agent: hookAgent(agentId, cwd),
    paseo: fakePaseo().api,
    notifications: recordings().service,
    signal: new AbortController().signal,
  };
}

function tool(orchestrator: StudioOrchestrator, name: string): AgentToolDefinition {
  const found = [...orchestrator.tools, ...orchestrator.workerTools()].find(
    (candidate) => candidate.name === name,
  );
  if (!found) throw new Error(`Missing tool ${name}`);
  return found;
}

function run(
  orchestrator: StudioOrchestrator,
  name: string,
  input: unknown,
  context: AgentToolContext,
): Promise<AgentToolResult> {
  const definition = tool(orchestrator, name);
  // The daemon validates a tool's raw input against its schema before `execute` runs.
  return Promise.resolve(definition.execute(definition.input.parse(input), context));
}

function text(result: AgentToolResult): string {
  return result.text ?? "";
}

/** A thrown tool error reaches the calling agent as the tool call's error message. */
async function expectPointed(call: Promise<AgentToolResult>, message: string): Promise<void> {
  await expect(call).rejects.toThrow(message);
}

const SUCCEEDED: PluginTurnOutcome = { kind: "completed" };

let root: string;
let cwd: string;
let orchestrator: StudioOrchestrator;
let paseo: FakePaseo;

function createOrchestrator(paseoApi: PaseoApi, service: PluginNotifications, now?: () => Date) {
  return new StudioOrchestrator({
    store: new StudioTaskStore(),
    paseo: paseoApi,
    notifications: service,
    ...(now ? { now } : {}),
  });
}

function dispatchInput(overrides: Record<string, unknown> = {}) {
  return {
    provider: "claude/sonnet",
    workOrder: {
      projectId: "p-1",
      sceneId: "scene_01",
      startMs: 0,
      endMs: 4000,
      outputPath: "scenes/scene_01.html",
      designSpec: "Title card with a fade-in headline.",
      acceptanceCriteria: ["Headline is centered"],
      ...overrides,
    },
  };
}

async function taskRecord(taskId: string): Promise<TaskRecord> {
  const raw = JSON.parse(await readFile(join(cwd, ".studio", "task.json"), "utf8"));
  return StudioProjectStateSchema.parse(raw).tasks[taskId]!;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "studio-orchestrator-"));
  cwd = join(root, "workspace");
  await mkdir(cwd);
  paseo = fakePaseo();
  orchestrator = createOrchestrator(paseo.api, recordings().service);
});

afterEach(async () => {
  orchestrator.dispose();
  await rm(root, { recursive: true, force: true });
  vi.useRealTimers();
});

describe("studio_init_task", () => {
  test("creates the workspace layout and returns absolute paths", async () => {
    const result = await run(
      orchestrator,
      "studio_init_task",
      { title: "Launch" },
      toolContext(cwd),
    );
    expect(result.isError).not.toBe(true);

    for (const name of ["scenes", "assets", "previews", "output"]) {
      expect((await stat(join(cwd, name))).isDirectory()).toBe(true);
    }
    const structured = result.structuredContent as {
      paths: Record<string, string>;
      project: { title: string; canvasWidth: number; fps: number };
    };
    expect(structured.paths).toEqual({
      scenes: join(cwd, "scenes"),
      assets: join(cwd, "assets"),
      previews: join(cwd, "previews"),
      output: join(cwd, "output"),
      manifest: join(cwd, ".studio", "task.json"),
    });
    expect(structured.project.title).toBe("Launch");
    expect(structured.project.canvasWidth).toBe(1080);
    expect(structured.project.fps).toBe(30);
  });

  test("keeps the first init's project defaults", async () => {
    await run(orchestrator, "studio_init_task", { canvasWidth: 720, fps: 24 }, toolContext(cwd));
    const second = await run(
      orchestrator,
      "studio_init_task",
      { canvasWidth: 1920 },
      toolContext(cwd),
    );
    const { project } = second.structuredContent as {
      project: { canvasWidth: number; fps: number };
    };
    expect(project.canvasWidth).toBe(720);
    expect(project.fps).toBe(24);
  });
});

describe("studio_dispatch_work_order", () => {
  beforeEach(async () => {
    await run(orchestrator, "studio_init_task", {}, toolContext(cwd));
  });

  test("creates a child worker, writes the task record, and disables orchestration tools", async () => {
    const result = await run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput(),
      toolContext(cwd),
    );
    expect(result.isError).not.toBe(true);

    expect(paseo.create).toHaveBeenCalledTimes(1);
    const options = paseo.create.mock.calls[0]![0] as {
      config: { provider: string; paseoTools?: { disabledTools: string[] } };
      cwd: string;
      parent: string;
      prompt: string;
      metadata: Record<string, string>;
    };
    expect(options.cwd).toBe(cwd);
    expect(options.parent).toBe(MASTER_ID);
    expect(options.config.provider).toBe("claude/sonnet");
    expect(options.config.paseoTools?.disabledTools).toEqual([
      "create_agent",
      "create_workspace",
      "send_agent_prompt",
      "kill_agent",
      "cancel_agent",
      "archive_agent",
    ]);
    expect(options.prompt).toContain("scenes/scene_01.html");

    const { task } = result.structuredContent as { task: TaskRecord };
    expect(task).toMatchObject({
      workerAgentId: WORKER_ID,
      parentAgentId: MASTER_ID,
      attempt: 1,
      status: "running",
      workOrder: {
        taskId: task.taskId,
        projectId: "p-1",
        canvasWidth: 1080,
        canvasHeight: 1920,
        maxReworks: 3,
        executionTimeoutMs: 300_000,
      },
    });
    if (task.deadlineAt === null) throw new Error("expected a deadline");
    // The task's own clock can tick between the record write and the deadline, so allow one ms.
    expect(
      Math.abs(Date.parse(task.deadlineAt) - Date.parse(task.createdAt) - 300_000),
    ).toBeLessThanOrEqual(1);
    expect(await taskRecord(task.taskId)).toEqual(task);
    expect(options.metadata).toEqual({
      [STUDIO_TASK_METADATA_KEY]: task.taskId,
      studioRole: "worker",
    });
  });

  test("keeps orchestration tools when the caller opts out", async () => {
    await run(
      orchestrator,
      "studio_dispatch_work_order",
      { ...dispatchInput(), disableOrchestrationTools: false },
      toolContext(cwd),
    );
    const options = paseo.create.mock.calls[0]![0] as { config: { paseoTools?: unknown } };
    expect(options.config.paseoTools).toBeUndefined();
  });

  test("rejects an output path that escapes scenes/", async () => {
    const dispatch = run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput({ outputPath: "../outside.html" }),
      toolContext(cwd),
    );
    await expectPointed(dispatch, "must stay inside");
    expect(paseo.create).not.toHaveBeenCalled();
  });

  test("rejects an absolute output path outside the workspace", async () => {
    const dispatch = run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput({ outputPath: join(root, "elsewhere", "scene.html") }),
      toolContext(cwd),
    );
    await expectPointed(dispatch, "must stay inside");
    expect(paseo.create).not.toHaveBeenCalled();
  });

  test("rejects a scene path that leaves scenes/ through a symlink", async () => {
    const outside = join(root, "outside");
    await mkdir(outside);
    await symlink(outside, join(cwd, "scenes", "linked"));
    const dispatch = run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput({ outputPath: "linked/scene.html" }),
      toolContext(cwd),
    );
    await expectPointed(dispatch, "symlink");
    expect(paseo.create).not.toHaveBeenCalled();
  });

  test("seeds the scene file with the declared duration", async () => {
    await run(orchestrator, "studio_dispatch_work_order", dispatchInput(), toolContext(cwd));
    const html = await readFile(join(cwd, "scenes", "scene_01.html"), "utf8");
    expect(html).toContain('<meta name="paseo-video-duration" content="4000" />');
  });

  test("requires studio_init_task first", async () => {
    await rm(join(cwd, ".studio"), { recursive: true });
    const fresh = createOrchestrator(paseo.api, recordings().service);
    try {
      await expectPointed(
        run(fresh, "studio_dispatch_work_order", dispatchInput(), toolContext(cwd)),
        "studio_init_task",
      );
    } finally {
      fresh.dispose();
    }
  });
});

describe("studio_report_result", () => {
  let taskId: string;

  beforeEach(async () => {
    await run(orchestrator, "studio_init_task", {}, toolContext(cwd));
    const dispatched = await run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput(),
      toolContext(cwd),
    );
    taskId = (dispatched.structuredContent as { task: TaskRecord }).task.taskId;
  });

  function report(overrides: Record<string, unknown> = {}) {
    return {
      taskId,
      status: "succeeded",
      summary: "Scene is ready.",
      artifacts: [{ kind: "scene", path: "scenes/scene_01.html" }],
      acceptance: [{ criterion: "Headline is centered", passed: true }],
      ...overrides,
    };
  }

  test("stores a report whose artifacts exist inside the workspace", async () => {
    const result = await run(
      orchestrator,
      "studio_report_result",
      report(),
      toolContext(cwd, WORKER_ID),
    );
    expect(result.isError).not.toBe(true);
    const stored = await taskRecord(taskId);
    expect(stored.lastReport?.status).toBe("succeeded");
  });

  test("flags artifacts outside the workspace by name", async () => {
    const outside = join(root, "secret.txt");
    await writeFile(outside, "x");
    const result = await run(
      orchestrator,
      "studio_report_result",
      report({ artifacts: [{ kind: "other", path: outside }] }),
      toolContext(cwd, WORKER_ID),
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain(join(root, "secret.txt"));
  });

  test("rejects a report whose artifacts do not exist", async () => {
    const result = await run(
      orchestrator,
      "studio_report_result",
      report({ artifacts: [{ kind: "preview", path: "previews/gone.png" }] }),
      toolContext(cwd, WORKER_ID),
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("previews/gone.png");
  });

  test("refuses reports from agents that do not own the task", async () => {
    const result = await run(
      orchestrator,
      "studio_report_result",
      report(),
      toolContext(cwd, "stranger"),
    );
    expect(result.isError).toBe(true);
  });

  test("refuses reports once the task is no longer running", async () => {
    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
    const result = await run(
      orchestrator,
      "studio_report_result",
      report(),
      toolContext(cwd, WORKER_ID),
    );
    expect(result.isError).toBe(true);
  });
});

describe("agent.turn.after", () => {
  let taskId: string;
  let scenePath: string;

  beforeEach(async () => {
    await run(orchestrator, "studio_init_task", {}, toolContext(cwd));
    scenePath = "scenes/scene_01.html";
    const dispatched = await run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput({ taskId: "task_1", maxReworks: 2 }),
      toolContext(cwd),
    );
    taskId = (dispatched.structuredContent as { task: TaskRecord }).task.taskId;
  });

  async function report(status: "succeeded" | "blocked") {
    return run(
      orchestrator,
      "studio_report_result",
      {
        taskId,
        status,
        summary: "Done.",
        artifacts: [{ kind: "scene", path: scenePath }],
        acceptance: [{ criterion: "Headline is centered", passed: status === "succeeded" }],
        ...(status === "blocked" ? { notes: "Fonts never loaded." } : {}),
      },
      toolContext(cwd, WORKER_ID),
    );
  }

  test("completes the task, records the attempt, and appends a timeline row to the Master", async () => {
    await report("succeeded");
    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
    const task = await taskRecord(taskId);
    expect(task.status).toBe("completed");
    expect(task.deadlineAt).toBeNull();
    expect(task.history[0]).toMatchObject({ attempt: 1, summary: "Done." });
    expect(paseo.append).toHaveBeenCalledTimes(1);
    expect((paseo.append.mock.calls[0]![0] as { id: string }).id).toBe(`studio-task-${taskId}`);
    const masterSend = paseo.sendByAgent.get(MASTER_ID);
    expect(masterSend).toHaveBeenCalledTimes(1);
    expect(masterSend?.mock.calls[0]?.[0]).toContain("<studio-task-notification>");
    expect(masterSend?.mock.calls[0]?.[0]).toContain(`- [scene] ${scenePath}`);
  });

  test("holds a worker that reported blocked for review", async () => {
    await report("blocked");
    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
    const task = await taskRecord(taskId);
    expect(task.status).toBe("rework_requested");
    expect(task.history[0]?.feedback).toBe("Fonts never loaded.");
  });

  test("holds a worker that ended without a report for review", async () => {
    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
    const task = await taskRecord(taskId);
    expect(task.status).toBe("rework_requested");
    expect(task.history[0]?.endedAt).toBeDefined();
    expect(task.deadlineAt).toBeNull();
  });

  test("does not carry an earlier attempt's report into a rework turn", async () => {
    await report("succeeded");
    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
    await run(
      orchestrator,
      "studio_request_rework",
      { taskId, feedback: "Ship it" },
      toolContext(cwd),
    );

    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
    const task = await taskRecord(taskId);
    expect(task.status).toBe("rework_requested");
    expect(task.attempt).toBe(2);
  });

  test("ignores agents that run no task", async () => {
    await orchestrator.onTurnAfter({ agent: hookAgent("unrelated", cwd), outcome: SUCCEEDED });
    expect((await taskRecord(taskId)).status).toBe("running");
  });
});

describe("studio_request_rework", () => {
  let taskId: string;

  beforeEach(async () => {
    await run(orchestrator, "studio_init_task", {}, toolContext(cwd));
    const dispatched = await run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput({ maxReworks: 2 }),
      toolContext(cwd),
    );
    taskId = (dispatched.structuredContent as { task: TaskRecord }).task.taskId;
    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
  });

  test("increments the attempt and sends feedback to the same worker session", async () => {
    const result = await run(
      orchestrator,
      "studio_request_rework",
      { taskId, feedback: "Headline overflows the safe area." },
      toolContext(cwd),
    );
    expect(result.isError).not.toBe(true);
    const workerSend = paseo.sendByAgent.get(WORKER_ID);
    expect(workerSend).toHaveBeenCalledTimes(1);
    expect(workerSend?.mock.calls[0]).toEqual([expect.stringContaining("Headline overflows")]);

    const task = await taskRecord(taskId);
    expect(task.attempt).toBe(2);
    expect(task.status).toBe("running");
    expect(task.history.map((entry) => entry.feedback)).toEqual([
      undefined,
      "Headline overflows the safe area.",
    ]);
    expect(task.deadlineAt).not.toBeNull();
  });

  test("respects extendTimeoutMs for the new deadline", async () => {
    await run(
      orchestrator,
      "studio_request_rework",
      { taskId, feedback: "Longer animation", extendTimeoutMs: 60_000 },
      toolContext(cwd),
    );
    const task = await taskRecord(taskId);
    if (task.deadlineAt === null) throw new Error("expected a deadline");
    expect(Date.parse(task.deadlineAt) - Date.parse(task.updatedAt)).toBe(60_000);
  });

  test("stops at maxReworks with isError and marks the task exhausted", async () => {
    await run(orchestrator, "studio_request_rework", { taskId, feedback: "One" }, toolContext(cwd));
    await orchestrator.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
    const result = await run(
      orchestrator,
      "studio_request_rework",
      { taskId, feedback: "Two" },
      toolContext(cwd),
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("stop-loss");
    expect(paseo.sendByAgent.get(WORKER_ID)).toHaveBeenCalledTimes(1);

    const task = await taskRecord(taskId);
    expect(task.status).toBe("exhausted");
    expect(task.attempt).toBe(2);
  });

  test("refuses a rework that would run past maxReworks", async () => {
    await run(orchestrator, "studio_request_rework", { taskId, feedback: "One" }, toolContext(cwd));
    const result = await run(
      orchestrator,
      "studio_request_rework",
      { taskId, feedback: "Two" },
      toolContext(cwd),
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("stop-loss");
    expect((await taskRecord(taskId)).attempt).toBe(2);
  });
});

describe("deadline stop-loss", () => {
  test("cancels the worker, marks the task timed out, and notifies the Master", async () => {
    vi.useFakeTimers();
    const { notifications, service } = recordings();
    const timed = createOrchestrator(paseo.api, service);
    try {
      await run(timed, "studio_init_task", {}, toolContext(cwd));
      const dispatched = await run(
        timed,
        "studio_dispatch_work_order",
        dispatchInput({ executionTimeoutMs: 1_000 }),
        toolContext(cwd),
      );
      const taskId = (dispatched.structuredContent as { task: TaskRecord }).task.taskId;

      await vi.advanceTimersByTimeAsync(999);
      expect(paseo.cancel).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await vi.waitFor(() => expect(paseo.cancel).toHaveBeenCalledTimes(1));
      expect(paseo.send).toHaveBeenCalledWith(expect.stringContaining("timed_out"));
      expect(notifications).toHaveLength(1);
      expect((await taskRecord(taskId)).status).toBe("timed_out");
    } finally {
      timed.dispose();
    }
  });

  test("does not fire after the worker's turn ends", async () => {
    vi.useFakeTimers();
    const late = createOrchestrator(paseo.api, recordings().service);
    try {
      await run(late, "studio_init_task", {}, toolContext(cwd));
      await run(
        late,
        "studio_dispatch_work_order",
        dispatchInput({ executionTimeoutMs: 1_000 }),
        toolContext(cwd),
      );
      await late.onTurnAfter({ agent: hookAgent(WORKER_ID, cwd), outcome: SUCCEEDED });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(paseo.cancel).not.toHaveBeenCalled();
    } finally {
      late.dispose();
    }
  });

  test("cleanup clears pending deadlines", async () => {
    vi.useFakeTimers();
    try {
      await run(orchestrator, "studio_init_task", {}, toolContext(cwd));
      await run(orchestrator, "studio_dispatch_work_order", dispatchInput(), toolContext(cwd));
      orchestrator.dispose();
      await vi.advanceTimersByTimeAsync(400_000);
      expect(paseo.cancel).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("studio_request_rework while the worker runs", () => {
  test("reports the running state instead of queuing another prompt", async () => {
    await run(orchestrator, "studio_init_task", {}, toolContext(cwd));
    // The worker is still on its first turn: nothing has ended yet.
    const dispatched = await run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput(),
      toolContext(cwd),
    );
    const taskId = (dispatched.structuredContent as { task: TaskRecord }).task.taskId;
    const result = await run(
      orchestrator,
      "studio_request_rework",
      { taskId, feedback: "Too early" },
      toolContext(cwd),
    );
    expect(result.isError).toBe(true);
    expect(text(result)).toContain("still running");
    expect(paseo.send).not.toHaveBeenCalled();
  });
});

describe("studio_get_task_status", () => {
  test("summarizes the project and every task", async () => {
    const before = await run(orchestrator, "studio_get_task_status", {}, toolContext(cwd));
    expect(before.structuredContent).toEqual({ status: "uninitialized" });

    await run(orchestrator, "studio_init_task", { title: "Launch" }, toolContext(cwd));
    const dispatched = await run(
      orchestrator,
      "studio_dispatch_work_order",
      dispatchInput(),
      toolContext(cwd),
    );
    const taskId = (dispatched.structuredContent as { task: TaskRecord }).task.taskId;

    const after = await run(orchestrator, "studio_get_task_status", {}, toolContext(cwd));
    const structured = after.structuredContent as { tasks: TaskRecord[] };
    expect(structured.tasks.map((task) => task.taskId)).toEqual([taskId]);
    expect(text(after)).toContain("Launch");
    expect(text(after)).toContain("running attempt 1/3");

    const single = await run(orchestrator, "studio_get_task_status", { taskId }, toolContext(cwd));
    expect(text(single)).toContain(taskId);
  });
});

describe("toolsForOpen", () => {
  test("gives workers the report tool and everyone else the Master tools", () => {
    expect(
      toolsForOpen(orchestrator, { agentId: "master", metadata: {} }).map((item) => item.name),
    ).toEqual([
      "studio_init_task",
      "studio_dispatch_work_order",
      "studio_request_rework",
      "studio_get_task_status",
    ]);
    expect(
      toolsForOpen(orchestrator, {
        agentId: "worker",
        metadata: { [STUDIO_TASK_METADATA_KEY]: "task-1" },
      }).map((item) => item.name),
    ).toEqual(["studio_report_result"]);
  });

  test("gives the Video Studio Bot the Master tools", () => {
    expect(
      toolsForOpen(orchestrator, {
        agentId: "director",
        metadata: { agentProfileId: "video-studio" },
      }).map((item) => item.name),
    ).toEqual([
      "studio_init_task",
      "studio_dispatch_work_order",
      "studio_request_rework",
      "studio_get_task_status",
    ]);
  });

  test("keeps the session's own tools for a custom Bot, none, or no Bot at all", () => {
    const own = [{ name: "read_file" }, { name: "run_command" }] as AgentToolDefinition[];
    for (const metadata of [
      { agentProfileId: "my-bot" },
      { agentProfileId: "my-bot", botSkills: ["huashu-art-motion"] },
      { agentProfileId: "none" },
      { agentProfileId: null },
    ]) {
      expect(toolsForOpen(orchestrator, { agentId: "custom", metadata, tools: own })).toEqual(own);
    }
    expect(
      toolsForOpen(orchestrator, { agentId: "cli", metadata: {} }).map((item) => item.name),
    ).toEqual([
      "studio_init_task",
      "studio_dispatch_work_order",
      "studio_request_rework",
      "studio_get_task_status",
    ]);
  });

  test("gives a worker the report tool even when it names a custom Bot", () => {
    expect(
      toolsForOpen(orchestrator, {
        agentId: "worker",
        metadata: { studioRole: "worker", agentProfileId: "my-bot" },
      }).map((item) => item.name),
    ).toEqual(["studio_report_result"]);
  });
});
