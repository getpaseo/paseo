import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AcpSessionObserverEvent } from "@getpaseo/plugin/server/acp";
import { afterEach, describe, expect, it } from "vitest";
import {
  findInternalAntigravitySessionIds,
  formatSwarmSubtitle,
  parseSwarmAdded,
  parseSwarmKilled,
  parseSwarmStatusSnapshot,
  parseSwarmSwitched,
  parseSwarmTitled,
  resolveAntigravityAppDataDir,
  SWARM_MODEL_SWITCH_RE,
  swarmDirPath,
} from "./subagent-transcript.js";
import { createAntigravitySubagentObserver } from "./subagents.js";
import { mapToolCall } from "./tool-calls.js";
import { writeTranscript } from "./test/transcript-fixtures.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix = "paseo-agy-swarm-"): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function writeSwarmJson(
  appDataDir: string,
  coordinatorId: string,
  fileName: "members.json" | "plan.json",
  payload: unknown,
): Promise<void> {
  const dir = swarmDirPath(appDataDir, coordinatorId);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, fileName), JSON.stringify(payload), "utf8");
}

function createObserverHarness(params: {
  homeDir: string;
  sessionId?: string;
  nativeSessionId: string;
  cwd: string;
  history: "skip" | "replay";
}) {
  const events: AcpSessionObserverEvent[] = [];
  const observer = createAntigravitySubagentObserver({
    sessionId: params.sessionId ?? "root-session",
    nativeSessionId: params.nativeSessionId,
    cwd: params.cwd,
    launch: {
      command: "agy",
      args: ["acp"],
      env: { HOME: params.homeDir },
    },
    history: params.history,
    emit(event) {
      events.push(event);
    },
  });
  if (!observer) throw new Error("Expected Antigravity subagent observer");
  return { observer, events };
}

describe("antigravity swarm transcript parsers and tool details", () => {
  it("parses single, batch array, conversation_ids map, and top-level array swarm add payloads", () => {
    expect(
      parseSwarmAdded(
        JSON.stringify({
          status: "added",
          name: "parser",
          conversation_id: "conv-1",
          model: "model-alpha",
          model_display_name: "Model Alpha (High)",
          workspace: "/repo/wt-1",
        }),
      ),
    ).toEqual([
      {
        conversationId: "conv-1",
        name: "parser",
        model: "Model Alpha (High)",
        workspace: "/repo/wt-1",
      },
    ]);

    expect(
      parseSwarmAdded(
        JSON.stringify({
          status: "added",
          model_display_name: "Model Beta (Medium)",
          members: [
            { name: "audit-1", conversation_id: "conv-a1" },
            { name: "audit-2", conversation_id: "conv-a2", workspace: "/repo/wt-2" },
          ],
        }),
      ),
    ).toEqual([
      { conversationId: "conv-a1", name: "audit-1", model: "Model Beta (Medium)" },
      {
        conversationId: "conv-a2",
        name: "audit-2",
        model: "Model Beta (Medium)",
        workspace: "/repo/wt-2",
      },
    ]);

    expect(
      parseSwarmAdded(
        JSON.stringify({
          status: "added",
          conversation_ids: { "slice-1": "conv-s1", "slice-2": "conv-s2" },
          model: "model-gamma",
        }),
      ),
    ).toEqual([
      { conversationId: "conv-s1", name: "slice-1", model: "model-gamma" },
      { conversationId: "conv-s2", name: "slice-2", model: "model-gamma" },
    ]);

    expect(
      parseSwarmAdded(
        JSON.stringify([
          { status: "added", name: "w-1", conversation_id: "conv-w1" },
          { status: "added", name: "w-2", conversation_id: "conv-w2" },
        ]),
      ),
    ).toEqual([
      { conversationId: "conv-w1", name: "w-1" },
      { conversationId: "conv-w2", name: "w-2" },
    ]);
  });

  it("matches both self and coordinator model-switch notices", () => {
    expect(
      SWARM_MODEL_SWITCH_RE.test(
        "<SYSTEM_MESSAGE>\nYou switched to the model model-beta. Continue working.",
      ),
    ).toBe(true);
    expect(
      SWARM_MODEL_SWITCH_RE.test(
        "<SYSTEM_MESSAGE>\nThe coordinator switched you to the model model-beta. Continue working.",
      ),
    ).toBe(true);
    expect(
      SWARM_MODEL_SWITCH_RE.test(
        "<SYSTEM_MESSAGE>\nworker-lead switched you to the model model-beta.",
      ),
    ).toBe(true);
  });

  it("parses swarm title, model switch, kill, and status snapshots", () => {
    expect(parseSwarmTitled('{"status":"titled","title":"Parser rewrite"}')).toBe("Parser rewrite");
    expect(
      parseSwarmSwitched(
        '{"status":"switched","name":"parser","model":"model-b","model_display_name":"Model B (Low)"}',
      ),
    ).toEqual({ names: ["parser"], model: "Model B (Low)" });
    expect(parseSwarmKilled('{"status":"killed","names":["worker-1","worker-2"]}')).toEqual([
      "worker-1",
      "worker-2",
    ]);
    expect(
      parseSwarmStatusSnapshot(
        JSON.stringify({
          title: "Parser rewrite",
          members: [
            {
              name: "parser",
              role: "worker",
              state: "waiting",
              killed: false,
              model_display_name: "Model A (High)",
            },
          ],
        }),
      ),
    ).toEqual({
      title: "Parser rewrite",
      members: [
        {
          name: "parser",
          role: "worker",
          state: "waiting",
          killed: false,
          model_display_name: "Model A (High)",
        },
      ],
    });
    expect(
      formatSwarmSubtitle({
        state: "waiting",
        model: "Model A (High)",
        swarmTitle: "Parser rewrite",
      }),
    ).toBe("Swarm: Parser rewrite · waiting · Model A (High)");
  });

  it("maps batch swarm add, channels, read_board status, and swarm_wait tool details", () => {
    const batchAdd = mapToolCall(
      {
        id: "call-batch",
        name: "swarm",
        title: "Swarm",
        kind: "other",
        status: "completed",
        input: {
          action: "add",
          name: "auditor",
          brief: "Audit assigned module.",
          tasks: ["Audit parser.ts", "Audit lexer.ts"],
          workspace: "share",
          fork: "coordinator",
          channels: ["compiler"],
        },
        output: '{"status":"added"}',
        locations: [],
      },
      {},
    );
    expect(batchAdd.detail).toEqual({
      type: "plain_text",
      icon: "bot",
      label: "add auditor (x2)",
      text: [
        "Action: add\nName: auditor\nCount: 2\nWorkspace: share\nFork: coordinator\nChannels: #compiler",
        "Audit assigned module.",
        "Tasks:\n1. Audit parser.ts\n2. Audit lexer.ts",
        '{"status":"added"}',
      ].join("\n\n"),
    });

    const boardStatus = mapToolCall(
      {
        id: "call-status",
        name: "read_board",
        title: "Read board",
        kind: "other",
        status: "completed",
        input: { status: true, channel: "compiler" },
        output: "table",
        locations: [],
      },
      {},
    );
    expect(boardStatus.detail).toEqual({
      type: "plain_text",
      icon: "bot",
      label: "Board status #compiler",
      text: "table",
    });

    const waitAny = mapToolCall(
      {
        id: "call-wait",
        name: "swarm_wait",
        title: "Swarm wait",
        kind: "other",
        status: "completed",
        input: { since: 12, mentions_only: false },
        output: "waiting",
        locations: [],
      },
      {},
    );
    expect(waitAny.detail).toEqual({
      type: "plain_text",
      icon: "bot",
      label: "Wait for any board post after #12",
      text: "waiting",
    });
  });
});

describe("antigravity swarm observer lifecycle and recovery", () => {
  it("handles batch swarm add, group kill, title, model switch, and coordinator wakeups under a custom subscription HOME", async () => {
    const subHome = await makeTempDir("paseo-sub-home-");
    const appDataDir = resolveAntigravityAppDataDir({
      command: "agy",
      args: ["acp"],
      env: { HOME: subHome },
    });
    expect(appDataDir).toBe(path.join(subHome, ".gemini", "antigravity-cli"));

    const coordId = "coord-batch-1";
    const { observer, events } = createObserverHarness({
      homeDir: subHome,
      nativeSessionId: coordId,
      cwd: "/repo",
      history: "skip",
    });
    try {
      await observer.onReady?.();

      observer.onToolCall?.({
        id: "call-title",
        name: "swarm",
        title: "Swarm",
        status: "completed",
        input: { action: "title", title: "Shard audit" },
        output: '{"status":"titled","title":"Shard audit"}',
        locations: [],
      });
      observer.onToolCall?.({
        id: "call-add-batch",
        name: "swarm",
        title: "Swarm",
        status: "completed",
        input: {
          action: "add",
          name: "worker",
          brief: "Inspect assigned file.",
          tasks: ["Inspect a.ts", "Inspect b.ts"],
          model: "model-alpha",
        },
        output: null,
        locations: [],
      });

      await writeTranscript(appDataDir!, coordId, [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          tool_calls: [
            {
              name: "swarm",
              args: { action: '"title"', title: '"Shard audit"' },
            },
            {
              name: "swarm",
              args: {
                action: '"add"',
                name: '"worker"',
                brief: '"Inspect assigned file."',
                tasks: '["Inspect a.ts","Inspect b.ts"]',
                model: '"model-alpha"',
              },
            },
          ],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content: '{"status":"titled","title":"Shard audit"}',
        },
        {
          step_index: 2,
          type: "GENERIC",
          status: "DONE",
          content: JSON.stringify({
            status: "added",
            members: [
              {
                name: "worker-1",
                conversation_id: "conv-w1",
                model_display_name: "Model Alpha (High)",
                workspace: "/repo/wt-1",
              },
              {
                name: "worker-2",
                conversation_id: "conv-w2",
                model_display_name: "Model Alpha (High)",
                workspace: "/repo/wt-2",
              },
            ],
          }),
        },
      ]);

      await writeTranscript(appDataDir!, "conv-w1", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Checked a.ts",
          tool_calls: [{ name: "swarm_wait", args: { since: "1" } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content: "Waiting for a message after #1.",
        },
      ]);
      await writeTranscript(appDataDir!, "conv-w2", [
        {
          step_index: 0,
          type: "PLANNER_RESPONSE",
          status: "DONE",
          content: "Checked b.ts",
          tool_calls: [{ name: "swarm_wait", args: { since: "1" } }],
        },
        {
          step_index: 1,
          type: "GENERIC",
          status: "DONE",
          content: "Waiting for a message after #1.",
        },
      ]);

      observer.onTurnEnd?.({ turnId: "t1", state: "completed" });
      const countOpened = () => events.filter((e) => e.type === "session.opened").length;
      const countWaitingUpdates = () =>
        events.filter(
          (e) =>
            e.type === "session.updated" &&
            e.subtitle === "Swarm: Shard audit · waiting · Model Alpha (High)",
        ).length;
      const hasModelBetaUpdate = () =>
        events.some(
          (e) =>
            e.type === "session.updated" &&
            e.sessionId === "conv-w1" &&
            e.subtitle?.includes("Model Beta (Medium)"),
        );
      const hasResumedReply = () =>
        events.some(
          (e) =>
            e.type === "timeline.item" &&
            e.sessionId === "conv-w1" &&
            e.item.type === "assistant_message" &&
            e.item.text === "Resumed on model-beta",
        );
      const countClosed = () => events.filter((e) => e.type === "session.closed").length;

      await expect.poll(countOpened, { timeout: 2_000 }).toBe(2);

      const opened = events.filter(
        (e): e is Extract<AcpSessionObserverEvent, { type: "session.opened" }> =>
          e.type === "session.opened",
      );
      expect(
        opened.map((e) => ({ id: e.sessionId, title: e.title, toolCallId: e.toolCallId })),
      ).toEqual([
        { id: "conv-w1", title: "worker-1", toolCallId: "call-add-batch" },
        { id: "conv-w2", title: "worker-2", toolCallId: "call-add-batch" },
      ]);
      expect(opened[0]!.description).toContain("Inspect a.ts");
      expect(opened[1]!.description).toContain("Inspect b.ts");
      expect(opened[0]!.subtitle).toBe("Swarm: Shard audit · working · Model Alpha (High)");

      // Both workers settle to waiting after swarm_wait completes.
      await expect.poll(countWaitingUpdates, { timeout: 2_000 }).toBe(2);

      // Coordinator switches worker-1's model and wakes it up.
      await writeTranscript(
        appDataDir!,
        "conv-w1",
        [
          {
            step_index: 2,
            type: "SYSTEM_MESSAGE",
            status: "DONE",
            content:
              "<SYSTEM_MESSAGE>\nThe coordinator switched you to the model model-beta. Continue.",
          },
          {
            step_index: 3,
            type: "PLANNER_RESPONSE",
            status: "DONE",
            content: "Resumed on model-beta",
          },
        ],
        "append",
      );
      observer.onToolCall?.({
        id: "call-model-1",
        name: "swarm",
        title: "Swarm",
        status: "completed",
        input: { action: "model", name: "worker-1", model: "Model Beta (Medium)" },
        output:
          '{"status":"switched","name":"worker-1","model_display_name":"Model Beta (Medium)"}',
        locations: [],
      });

      await expect.poll(hasModelBetaUpdate, { timeout: 2_000 }).toBe(true);
      await expect.poll(hasResumedReply, { timeout: 2_000 }).toBe(true);

      // Group kill by base name ("worker") closes both worker-1 and worker-2 with killed subtitle.
      observer.onToolCall?.({
        id: "call-kill-group",
        name: "swarm",
        title: "Swarm",
        status: "completed",
        input: { action: "kill", name: "worker" },
        output: '{"status":"killed","name":"worker"}',
        locations: [],
      });

      await expect.poll(countClosed, { timeout: 2_000 }).toBe(2);
      expect(
        events.some(
          (e) =>
            e.type === "session.updated" &&
            e.sessionId === "conv-w2" &&
            e.subtitle === "Swarm: Shard audit · killed · Model Alpha (High)",
        ),
      ).toBe(true);
    } finally {
      await observer.onClose?.();
    }
  });

  it("recovers nested swarm helpers, plan tasks, and states from members.json on replay and reconnect", async () => {
    const subHome = await makeTempDir("paseo-sub-replay-");
    const appDataDir = path.join(subHome, ".gemini", "antigravity-cli");
    const coordId = "coord-replay-1";

    await writeSwarmJson(appDataDir, coordId, "members.json", {
      title: "Refactor pipeline",
      members: {
        coordinator: {
          conversation_id: coordId,
          role: "coordinator",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
          model: "model-alpha",
        },
        lead: {
          conversation_id: "conv-lead",
          role: "worker",
          phase: "RUNNING",
          wake_mode: "mentions",
          killed: false,
          applied_model: "model-alpha",
        },
        "lead-helper": {
          conversation_id: "conv-helper",
          role: "worker",
          added_by: "lead",
          phase: "RUNNING",
          wake_mode: "working",
          killed: false,
          applied_model: "model-beta",
        },
        retired: {
          conversation_id: "conv-retired",
          role: "worker",
          phase: "KILLED",
          desired_state: "KILLED",
          wake_mode: "working",
          killed: true,
          applied_model: "model-alpha",
        },
      },
    });
    await writeSwarmJson(appDataDir, coordId, "plan.json", {
      goal: { title: "Refactor pipeline", line: "Split and verify stages." },
      tasks: {
        lead: "Coordinate module split",
        "lead-helper": "Verify parser edge cases",
      },
    });
    await writeTranscript(appDataDir, "conv-lead", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Lead status update" },
    ]);
    await writeTranscript(appDataDir, "conv-helper", [
      { step_index: 0, type: "PLANNER_RESPONSE", status: "DONE", content: "Helper running checks" },
    ]);
    await writeTranscript(appDataDir, "conv-retired", [
      {
        step_index: 0,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Final report before kill",
      },
    ]);

    // 1. Replay recovers all members (including killed) with parent nesting and transcripts.
    const replay = createObserverHarness({
      homeDir: subHome,
      nativeSessionId: coordId,
      cwd: "/repo",
      history: "replay",
    });
    try {
      await replay.observer.onReady?.();
      const opened = replay.events.filter(
        (e): e is Extract<AcpSessionObserverEvent, { type: "session.opened" }> =>
          e.type === "session.opened",
      );
      expect(
        opened.map((e) => ({
          id: e.sessionId,
          parent: e.parentSessionId,
          title: e.title,
          description: e.description,
          subtitle: e.subtitle,
        })),
      ).toEqual([
        {
          id: "conv-lead",
          parent: "root-session",
          title: "lead",
          description: "Coordinate module split",
          subtitle: "Swarm: Refactor pipeline · waiting · model-alpha",
        },
        {
          id: "conv-helper",
          parent: "conv-lead",
          title: "lead-helper",
          description: "Verify parser edge cases",
          subtitle: "Swarm: Refactor pipeline · working · model-beta",
        },
        {
          id: "conv-retired",
          parent: "root-session",
          title: "retired",
          description: undefined,
          subtitle: "Swarm: Refactor pipeline · killed · model-alpha",
        },
      ]);
      expect(
        replay.events.some((e) => e.type === "session.closed" && e.sessionId === "conv-retired"),
      ).toBe(true);
      expect(
        replay.events.some(
          (e) =>
            e.type === "timeline.item" &&
            e.sessionId === "conv-helper" &&
            e.item.type === "assistant_message" &&
            e.item.text === "Helper running checks",
        ),
      ).toBe(true);
    } finally {
      await replay.observer.onClose?.();
    }

    // 2. Reconnect (history: "skip") recovers live members (lead + nested lead-helper) and skips killed ones.
    const resume = createObserverHarness({
      homeDir: subHome,
      nativeSessionId: coordId,
      cwd: "/repo",
      history: "skip",
    });
    try {
      await resume.observer.onReady?.();
      const opened = resume.events.filter(
        (e): e is Extract<AcpSessionObserverEvent, { type: "session.opened" }> =>
          e.type === "session.opened",
      );
      expect(opened.map((e) => e.sessionId)).toEqual(["conv-lead", "conv-helper"]);
      expect(opened[1]!.parentSessionId).toBe("conv-lead");
    } finally {
      await resume.observer.onClose?.();
    }
  });

  it("filters swarm workers and internal subagents out of importable Antigravity sessions", async () => {
    const subHome = await makeTempDir("paseo-sub-import-");
    const appDataDir = path.join(subHome, ".gemini", "antigravity-cli");

    await writeSwarmJson(appDataDir, "coord-1", "members.json", {
      title: "UI audit",
      members: {
        coordinator: { conversation_id: "coord-1", role: "coordinator", killed: false },
        "worker-from-roster": {
          conversation_id: "worker-roster-id",
          role: "worker",
          killed: false,
        },
      },
    });
    await writeTranscript(appDataDir, "coord-1", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>Run swarm</USER_REQUEST>",
      },
    ]);
    await writeTranscript(appDataDir, "worker-transcript-id", [
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] sender=coord-1 content=<swarm_worker>Do task</swarm_worker>\n</SYSTEM_MESSAGE>",
      },
    ]);
    await writeTranscript(appDataDir, "subagent-transcript-id", [
      {
        step_index: 0,
        type: "SYSTEM_MESSAGE",
        status: "DONE",
        content:
          "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-04T05:00:00Z sender=coord-1 content=Investigate\n</SYSTEM_MESSAGE>",
      },
    ]);
    await writeTranscript(appDataDir, "regular-user-session", [
      {
        step_index: 0,
        type: "USER_INPUT",
        status: "DONE",
        content: "<USER_REQUEST>Hello</USER_REQUEST>",
      },
    ]);

    const internal = await findInternalAntigravitySessionIds(appDataDir, [
      { sessionId: "coord-1", cwd: "/repo" },
      { sessionId: "worker-roster-id", cwd: "/repo" },
      { sessionId: "worker-transcript-id", cwd: "/repo" },
      { sessionId: "subagent-transcript-id", cwd: "/repo" },
      {
        sessionId: "worker-worktree-id",
        cwd: `${appDataDir}/worktrees/abc123/swarm-fixer-deadbeef`,
      },
      { sessionId: "regular-user-session", cwd: "/repo" },
    ]);

    expect([...internal].sort()).toEqual([
      "subagent-transcript-id",
      "worker-roster-id",
      "worker-transcript-id",
      "worker-worktree-id",
    ]);
  });
});
