import { appendFileSync, closeSync, mkdirSync, openSync, writeFileSync, writeSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pino from "pino";
import { openDaemonDatabase } from "../../../database/index.js";
import { AgentManager } from "../../agent-manager.js";
import { createStoredAgentTimeline, timelineSchema } from "../../timeline/index.js";
import { ClaudeAgentClient } from "./agent.js";
import { claudeProjectDirSync } from "./project-dir.js";

/** Full-scale reproduction is opt-in: run this file with ROOT children --generate. */
export function generateReplayCorpus(
  root: string,
  size = { parentMiB: 395, childrenMiB: 362, children: 269 },
): { cwd: string; configDir: string } {
  const cwd = path.join(root, "repo");
  const configDir = path.join(root, "claude");
  mkdirSync(cwd, { recursive: true });
  const project = claudeProjectDirSync(cwd, { configDir });
  const subagents = path.join(project, "large-session", "subagents");
  mkdirSync(subagents, { recursive: true });
  const parent = path.join(project, "large-session.jsonl");
  const row = (value: unknown) => JSON.stringify(value) + "\n";
  // Large transcripts include records and context summaries that never become timeline items.
  // Generate those incrementally: the fixture generator itself must not hold the corpus.
  const padding = row({ type: "progress", data: "x".repeat(64 * 1024) });
  writeFileSync(parent, "");
  for (let i = 0; i < Math.ceil((size.parentMiB * 1024 * 1024) / padding.length); i++) {
    appendFileSync(parent, padding);
  }
  appendFileSync(parent, row({ type: "user", message: { content: "Open the large session" } }));
  for (let i = 0; i < size.children; i++) {
    const agentId = `child-${i}`;
    const id = `task-${i}`;
    appendFileSync(
      parent,
      row({
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id, name: "Task", input: { description: agentId } }],
        },
      }),
    );
    appendFileSync(
      parent,
      row({
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: id, content: "done" }] },
      }),
    );
    const file = path.join(subagents, `agent-${agentId}.jsonl`);
    writeFileSync(file, "");
    const summary = row({
      type: "user",
      isCompactSummary: true,
      isSidechain: true,
      agentId,
      message: { content: "x".repeat(64 * 1024) },
    });
    for (
      let j = 0;
      j < Math.ceil((size.childrenMiB * 1024 * 1024) / size.children / summary.length);
      j++
    )
      appendFileSync(file, summary);
    appendFileSync(
      file,
      row({
        type: "assistant",
        isSidechain: true,
        agentId,
        timestamp: "2026-07-26T06:28:00.000Z",
        message: {
          content: [{ type: "text", text: `History of ${agentId}` }],
          stop_reason: "end_turn",
        },
      }),
    );
    writeFileSync(
      path.join(subagents, `agent-${agentId}.meta.json`),
      JSON.stringify({ toolUseId: id }),
    );
  }
  return { cwd, configDir };
}

async function runDaemonMemoryFixture(root: string, client: ClaudeAgentClient): Promise<void> {
  const database = openDaemonDatabase({
    path: path.join(root, "paseo.db"),
    modules: [timelineSchema],
    logger: pino({ level: "silent" }),
  });
  const timeline = createStoredAgentTimeline(database);
  const manager = new AgentManager({
    clients: { claude: client },
    logger: pino({ level: "silent" }),
    timeline,
  });
  const agentId = "00000000-0000-4000-8000-000000006175";
  try {
    await manager.resumeAgentFromPersistence(
      { provider: "claude", sessionId: "large-session" },
      { cwd: path.join(root, "repo") },
      agentId,
    );
    const subagents = await manager.listProviderSubagents(agentId);
    const newestPage = await manager.fetchProviderSubagentTimeline(agentId, "task-0", {
      limit: 5,
    });
    const oldestInNewest = newestPage.rows[0]?.seq;
    const previousPage =
      oldestInNewest !== undefined
        ? await manager.fetchProviderSubagentTimeline(agentId, "task-0", {
            direction: "before",
            cursor: { epoch: newestPage.epoch, seq: oldestInNewest },
            limit: 5,
          })
        : { rows: [], hasOlder: false };
    await manager.closeAgent(agentId);
    // Reopening once SQLite holds the history must keep it without re-reading child timelines.
    await manager.resumeAgentFromPersistence(
      { provider: "claude", sessionId: "large-session" },
      { cwd: path.join(root, "repo") },
      agentId,
    );
    const reopenedNewest = await manager.fetchProviderSubagentTimeline(agentId, "task-0", {
      limit: 5,
    });
    const prefixOf = (row: { item: { type: string; text?: string } } | undefined) =>
      row?.item.type === "assistant_message" && typeof row.item.text === "string"
        ? row.item.text.slice(0, 16)
        : null;
    console.log(
      JSON.stringify({
        subagentCount: subagents.length,
        subagentStatus: subagents[0]?.status ?? null,
        newestCount: newestPage.rows.length,
        newestHasOlder: newestPage.hasOlder,
        newestLastPrefix: prefixOf(newestPage.rows.at(-1)),
        previousCount: previousPage.rows.length,
        previousLastPrefix: prefixOf(previousPage.rows.at(-1)),
        reopenedLastPrefix: prefixOf(reopenedNewest.rows.at(-1)),
        maxRSSKiB: process.resourceUsage().maxRSS,
      }),
    );
  } finally {
    await manager.closeAgent(agentId).catch(() => {});
    await timeline.close().catch(() => {});
    database.close();
  }
}

async function runProviderMemoryFixture(input: {
  root: string;
  mode: string;
  client: ClaudeAgentClient;
}): Promise<void> {
  const { root, mode, client } = input;
  const session = await client.resumeSession(
    { provider: "claude", sessionId: "large-session" },
    { cwd: path.join(root, "repo") },
  );
  let parentItems = 0;
  const completed = new Set<string>();
  const histories = new Set<string>();
  let visibleChildMessages = 0;
  let firstChildPrefix: string | null = null;
  let lastChildPrefix: string | null = null;
  for await (const event of session.streamHistory()) {
    if (event.type === "timeline") {
      parentItems++;
      continue;
    }
    if (event.type !== "provider_subagent") continue;
    if (event.event.type === "upsert" && event.event.status === "completed") {
      completed.add(event.event.id);
      continue;
    }
    if (event.event.type !== "timeline" || event.event.item.type !== "assistant_message") continue;
    if (mode === "visible-child") {
      visibleChildMessages++;
      const prefix = event.event.item.text.slice(0, 16);
      firstChildPrefix ??= prefix;
      lastChildPrefix = prefix;
    } else {
      histories.add(event.event.item.text);
    }
  }
  await session.close();
  console.log(
    JSON.stringify(
      mode === "visible-child"
        ? {
            parentItems,
            completed: completed.size,
            visibleChildMessages,
            firstChildPrefix,
            lastChildPrefix,
            maxRSSKiB: process.resourceUsage().maxRSS,
          }
        : {
            parentItems,
            completed: completed.size,
            histories: histories.size,
            maxRSSKiB: process.resourceUsage().maxRSS,
          },
    ),
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = process.argv[2];
  const mode = process.argv[3];
  if (!root || !mode) {
    throw new Error(
      "Usage: replay-memory.fixture.ts ROOT children|workflow|visible-child|visible-child-daemon [--generate]",
    );
  }
  if (process.argv.includes("--generate")) {
    if (mode === "workflow") generateWorkflowReplayCorpus(root);
    else if (mode === "visible-child" || mode === "visible-child-daemon")
      generateVisibleChildReplayCorpus(root);
    else generateReplayCorpus(root);
  }
  process.env.CLAUDE_CONFIG_DIR = path.join(root, "claude");
  const client = new ClaudeAgentClient({
    logger: pino({ level: "silent" }),
    queryFactory: () => {
      throw new Error("Replay must not query Claude");
    },
    resolveBinary: async () => process.execPath,
    resolveVersion: async () => "2.1.220",
  });
  if (mode === "visible-child-daemon") {
    await runDaemonMemoryFixture(root, client);
  } else {
    await runProviderMemoryFixture({ root, mode, client });
  }
}

export function generateVisibleChildReplayCorpus(
  root: string,
  options: { records?: number; recordBytes?: number } = {},
): { cwd: string; configDir: string } {
  const records = options.records ?? 2_400;
  const recordBytes = options.recordBytes ?? 128 * 1024;
  const cwd = path.join(root, "repo");
  const configDir = path.join(root, "claude");
  mkdirSync(cwd, { recursive: true });
  const project = claudeProjectDirSync(cwd, { configDir });
  const subagents = path.join(project, "large-session", "subagents");
  mkdirSync(subagents, { recursive: true });
  const agentId = "child-0";
  const taskId = "task-0";
  writeFileSync(
    path.join(project, "large-session.jsonl"),
    [
      { type: "user", message: { content: "Open the large child session" } },
      {
        type: "assistant",
        message: {
          content: [
            { type: "tool_use", id: taskId, name: "Task", input: { description: agentId } },
          ],
        },
      },
      {
        type: "user",
        message: { content: [{ type: "tool_result", tool_use_id: taskId, content: "done" }] },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  writeFileSync(
    path.join(subagents, `agent-${agentId}.meta.json`),
    JSON.stringify({ toolUseId: taskId }),
  );
  const childPath = path.join(subagents, `agent-${agentId}.jsonl`);
  const filler = "a".repeat(recordBytes);
  const fd = openSync(childPath, "w");
  try {
    for (let i = 0; i < records; i++) {
      const line =
        JSON.stringify({
          type: "assistant",
          uuid: `child-msg-${i}`,
          isSidechain: true,
          agentId,
          timestamp: "2026-07-26T06:28:00.000Z",
          message: {
            content: [{ type: "text", text: `record-${String(i).padStart(4, "0")}:${filler}` }],
            stop_reason: i === records - 1 ? "end_turn" : null,
          },
        }) + "\n";
      writeSync(fd, line);
    }
  } finally {
    closeSync(fd);
  }
  return { cwd, configDir };
}

export function generateWorkflowReplayCorpus(
  root: string,
  childMiB = 320,
): { cwd: string; configDir: string } {
  const cwd = path.join(root, "repo");
  const configDir = path.join(root, "claude");
  mkdirSync(cwd, { recursive: true });
  const project = claudeProjectDirSync(cwd, { configDir });
  const runId = "wf_large";
  const sessionDirectory = path.join(project, "large-session");
  const childrenDirectory = path.join(sessionDirectory, "subagents", "workflows", runId);
  mkdirSync(childrenDirectory, { recursive: true });
  mkdirSync(path.join(sessionDirectory, "workflows"), { recursive: true });
  writeFileSync(
    path.join(project, "large-session.jsonl"),
    [
      { type: "user", message: { content: "Open the large session" } },
      {
        type: "assistant",
        message: {
          content: [{ type: "tool_use", id: "workflow-task", name: "Workflow", input: {} }],
        },
      },
      {
        type: "user",
        message: {
          content: [
            {
              type: "tool_result",
              tool_use_id: "workflow-task",
              content: `Workflow launched in background.\nRun ID: ${runId}`,
            },
          ],
        },
      },
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n"),
  );
  writeFileSync(
    path.join(sessionDirectory, "workflows", `${runId}.json`),
    JSON.stringify({ runId, status: "completed", summary: "Large workflow" }),
  );
  for (let i = 0; i < 5; i++) {
    const file = path.join(childrenDirectory, `agent-child-${i}.jsonl`);
    writeFileSync(file, "");
    const prompt =
      JSON.stringify({
        type: "user",
        isSidechain: true,
        agentId: `child-${i}`,
        message: { content: "x".repeat(64 * 1024) },
      }) + "\n";
    for (let j = 0; j < Math.ceil((childMiB * 1024 * 1024) / prompt.length); j++)
      appendFileSync(file, prompt);
    appendFileSync(
      file,
      JSON.stringify({
        type: "assistant",
        isSidechain: true,
        agentId: `child-${i}`,
        timestamp: `2026-07-26T06:28:0${4 - i}.000Z`,
        message: {
          content: [{ type: "text", text: `History of child-${i}` }],
          stop_reason: "end_turn",
        },
      }) + "\n",
    );
  }
  return { cwd, configDir };
}
