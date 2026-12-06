import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, expect, test } from "vitest";

import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function startEchoDaemon() {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-message-search-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const daemon = await createTestPaseoDaemon({
    logger: pino({ level: "warn" }),
    pluginsEnabled: false,
    mcpEnabled: false,
    providerOverrides: {
      "acp-echo": {
        extends: "acp",
        label: "ACP Echo",
        command: [
          process.execPath,
          path.resolve(import.meta.dirname, "acp-echo-fixture.cjs"),
          path.join(root, "acp-pids"),
        ],
      },
    },
  });
  cleanups.push(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  cleanups.push(() => client.close());
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  return { client, cwd: root };
}

async function converse(client: DaemonClient, agentId: string, prompts: string[]) {
  for (const prompt of prompts) {
    await client.sendMessage(agentId, prompt);
    expect((await client.waitForFinish(agentId, 10_000)).status).toBe("idle");
  }
}

test("message search finds prompts and replies across agents, archived ones included", async () => {
  const { client, cwd } = await startEchoDaemon();
  const first = await client.createAgent({ provider: "acp-echo", cwd, title: "Login work" });
  await converse(client, first.id, ["fix the flaky login redirect", "unrelated question"]);
  const second = await client.createAgent({ provider: "acp-echo", cwd, title: "Safari bug" });
  await converse(client, second.id, ["why does LOGIN   redirect fail on Safari"]);
  await client.archiveAgent(first.id);

  const result = await client.searchAgentMessages({ query: "login redirect" });

  expect(result.error).toBeNull();
  expect(result.limited).toBe(false);
  expect(result).toMatchObject({ indexing: 0, unavailable: 0 });
  expect(
    result.results.map(({ agentId, agentTitle, role, preview, archived }) => ({
      agentId,
      agentTitle,
      role,
      preview,
      archived,
    })),
  ).toEqual([
    {
      agentId: second.id,
      agentTitle: "Safari bug",
      role: "assistant",
      preview: "echo: why does LOGIN redirect fail on Safari",
      archived: false,
    },
    {
      agentId: second.id,
      agentTitle: "Safari bug",
      role: "user",
      preview: "why does LOGIN redirect fail on Safari",
      archived: false,
    },
    {
      agentId: first.id,
      agentTitle: "Login work",
      role: "assistant",
      preview: "echo: fix the flaky login redirect",
      archived: true,
    },
    {
      agentId: first.id,
      agentTitle: "Login work",
      role: "user",
      preview: "fix the flaky login redirect",
      archived: true,
    },
  ]);
  const [newest] = result.results;
  const [match] = newest!.matches;
  expect(newest!.preview.slice(match!.start, match!.start + match!.length)).toBe("LOGIN redirect");

  // Each hit addresses the displayed message the agent's own timeline serves.
  for (const hit of result.results) {
    const timeline = await client.fetchAgentTimeline(hit.agentId, { limit: 0 });
    expect(timeline.epoch).toBe(hit.epoch);
    const entry = timeline.entries.find((candidate) => candidate.seqEnd === hit.seq);
    expect(entry?.item.type).toBe(`${hit.role}_message`);
  }
}, 60_000);

test("a message written after a search is found by the next search", async () => {
  const { client, cwd } = await startEchoDaemon();
  const agent = await client.createAgent({ provider: "acp-echo", cwd });
  await converse(client, agent.id, ["warm up the index"]);
  expect((await client.searchAgentMessages({ query: "lighthouse" })).results).toEqual([]);

  await converse(client, agent.id, ["check the lighthouse budget"]);

  const next = await client.searchAgentMessages({ query: "lighthouse" });
  expect(next.results.map((hit) => hit.preview)).toEqual([
    "echo: check the lighthouse budget",
    "check the lighthouse budget",
  ]);
}, 60_000);

test("message search returns nothing for a blank query and caps results at the limit", async () => {
  const { client, cwd } = await startEchoDaemon();
  const agent = await client.createAgent({ provider: "acp-echo", cwd });
  await converse(client, agent.id, ["deploy one", "deploy two"]);

  expect((await client.searchAgentMessages({ query: "  " })).results).toEqual([]);
  const limited = await client.searchAgentMessages({ query: "deploy", limit: 2 });
  expect(limited.results.map((hit) => hit.preview)).toEqual(["echo: deploy two", "deploy two"]);
  expect(limited.limited).toBe(true);
}, 60_000);

function isRunning(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("a session that predates the timeline store is indexed from its provider and found", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-message-search-backfill-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  await mkdir(cwd, { recursive: true });
  const pidPath = path.join(root, "acp-pids");
  const start = () =>
    createTestPaseoDaemon({
      paseoHomeRoot: root,
      cleanup: false,
      logger: pino({ level: "warn" }),
      pluginsEnabled: false,
      mcpEnabled: false,
      providerOverrides: {
        "acp-history": {
          extends: "acp",
          label: "ACP History",
          command: [
            process.execPath,
            path.resolve(import.meta.dirname, "acp-history-fixture.cjs"),
            path.join(root, "acp-sessions.json"),
            pidPath,
          ],
        },
      },
    });

  let daemon = await start();
  let client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
  await client.fetchAgents({ subscribe: {} });
  const agent = await client.createAgent({ provider: "acp-history", cwd, title: "Older session" });
  await converse(client, agent.id, ["rotate the signing secret", "unrelated follow-up"]);
  await client.archiveAgent(agent.id);
  await client.close();
  await daemon.close();

  // The daemon stored no timelines before #11410: that history exists only in the provider.
  const database = new DatabaseSync(path.join(root, ".paseo", "paseo.db"));
  const scope = database
    .prepare("SELECT id FROM timeline_scopes WHERE agent_id = ? AND subagent_id IS NULL")
    .get(agent.id) as { id: number };
  for (const table of [
    "timeline_text",
    "timeline_rows",
    "timeline_source_ranges",
    "timeline_retirements",
    "timeline_retired_keys",
  ]) {
    database.prepare(`DELETE FROM ${table} WHERE scope_id = ?`).run(scope.id);
  }
  database.prepare("DELETE FROM timeline_scopes WHERE id = ?").run(scope.id);
  database.close();
  const agentsDir = path.join(root, ".paseo", "agents");
  const recordFile = (await readdir(agentsDir, { recursive: true })).find((file) =>
    file.endsWith(`${agent.id}.json`),
  );
  const recordPath = path.join(agentsDir, recordFile!);
  const recordBefore = JSON.parse(await readFile(recordPath, "utf8"));

  daemon = await start();
  cleanups.push(() => daemon.close());
  client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  cleanups.push(() => client.close());
  await client.connect();

  const first = await client.searchAgentMessages({ query: "signing secret" });
  expect(first.indexing + first.results.length).toBeGreaterThan(0);
  let settled = first;
  await expect
    .poll(
      async () => {
        settled = await client.searchAgentMessages({ query: "signing secret" });
        return settled.indexing;
      },
      { timeout: 20_000 },
    )
    .toBe(0);

  expect(settled.unavailable).toBe(0);
  expect(settled.results.map(({ agentId, role, preview }) => ({ agentId, role, preview }))).toEqual(
    [
      { agentId: agent.id, role: "assistant", preview: "noted: rotate the signing secret" },
      { agentId: agent.id, role: "user", preview: "rotate the signing secret" },
    ],
  );
  // The import read history only: nothing loaded, no provider process left, the record untouched,
  // so History keeps its order.
  expect(daemon.daemon.agentManager.getAgent(agent.id)).toBeNull();
  const pids = (await readFile(pidPath, "utf8")).trim().split("\n").map(Number);
  await expect.poll(() => pids.filter(isRunning)).toEqual([]);
  expect(JSON.parse(await readFile(recordPath, "utf8"))).toEqual(recordBefore);
  // The imported history is the chat's own from now on.
  const timeline = await client.fetchAgentTimeline(agent.id, { limit: 0 });
  expect(timeline.epoch).toBe(settled.results[0]!.epoch);
}, 90_000);

test("a stored session that never had a provider session settles instead of indexing forever", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-message-search-draft-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const cwd = path.join(root, "project");
  const agentsDir = path.join(root, ".paseo", "agents");
  await mkdir(cwd, { recursive: true });
  await mkdir(agentsDir, { recursive: true });
  const at = "2026-11-01T10:00:00.000Z";
  await writeFile(
    path.join(agentsDir, "agent-draft.json"),
    JSON.stringify({
      id: "agent-draft",
      provider: "codex",
      cwd,
      createdAt: at,
      updatedAt: at,
      lastActivityAt: at,
      lastUserMessageAt: null,
      title: "Never started",
      labels: {},
      lastStatus: "idle",
      config: null,
      persistence: null,
    }),
  );
  const daemon = await createTestPaseoDaemon({
    paseoHomeRoot: root,
    cleanup: false,
    logger: pino({ level: "warn" }),
    pluginsEnabled: false,
    mcpEnabled: false,
  });
  cleanups.push(() => daemon.close());
  const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  cleanups.push(() => client.close());
  await client.connect();

  await client.searchAgentMessages({ query: "anything" });
  // The app searches again while anything is indexing; a settled session must stop that.
  await expect
    .poll(async () => (await client.searchAgentMessages({ query: "anything" })).indexing)
    .toBe(0);
  for (let attempt = 0; attempt < 3; attempt++) {
    expect(await client.searchAgentMessages({ query: "anything" })).toMatchObject({
      results: [],
      indexing: 0,
      unavailable: 0,
    });
  }
}, 60_000);
