import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { createTestPaseoDaemon } from "../../../../server/src/server/test-utils/paseo-daemon.js";
import { DaemonClient } from "../../../../server/src/server/test-utils/daemon-client.js";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";

const items: AgentTimelineItem[] = [
  { type: "user_message", text: "hello\n한국어", messageId: "u1", clientMessageId: "client1" },
  { type: "assistant_message", text: "answer", messageId: "a1" },
  { type: "reasoning", text: "thinking" },
  {
    type: "tool_call",
    callId: "c1",
    name: "example",
    status: "completed",
    error: null,
    detail: { type: "unknown", input: { x: [1, true, null] }, output: { result: "ok" } },
    metadata: { nested: { value: "retained" } },
  },
  { type: "todo", items: [{ text: "task", completed: false }] },
  { type: "error", message: "timeline error" },
  { type: "notification", level: "warning", message: "notice" },
  { type: "compaction", status: "completed", trigger: "auto", preTokens: 123 },
  {
    type: "plugin",
    id: "p1",
    pluginId: "example",
    kind: "card",
    version: 1,
    data: { x: [true, null] },
  },
  { type: "user_message", text: "ten" },
  { type: "user_message", text: "eleven" },
];

describe("attach JSON", () => {
  it.each([
    ["attach", "$id", "--json"],
    ["attach", "--json"],
    ["agent", "attach", "--json"],
    ["attach", "--format", "json"],
    ["agent", "attach", "--format", "json"],
    ["attach", "-o", "json"],
    ["--json", "attach"],
    ["--format", "json", "agent", "attach"],
    ["attach", "--json", "--format", "table"],
  ])(
    "streams history and live items with arguments starting with %s %s",
    async (...args) => {
      const daemon = await createTestPaseoDaemon();
      const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
      let child: ReturnType<typeof spawn> | undefined;
      try {
        await client.connect();
        const agent = await client.createAgent({ provider: "claude", cwd: daemon.paseoHome });
        for (const item of items)
          await daemon.daemon.agentManager.appendTimelineItem(agent.id, item);
        const history = await client.fetchAgentTimeline(agent.id, {
          direction: "tail",
          limit: 0,
          projection: "projected",
        });
        let stdout = "";
        let stderr = "";
        child = spawn(
          process.execPath,
          [
            "--conditions=source",
            "--import",
            "tsx",
            fileURLToPath(new URL("../../index.ts", import.meta.url)),
            "--host",
            `127.0.0.1:${daemon.port}`,
            ...args.map((arg) => (arg === "$id" ? agent.id : arg)),
            ...(args.includes("$id") ? [] : [agent.id]),
          ],
          {
            env: { ...process.env, NODE_NO_WARNINGS: "1", PASEO_HOME: daemon.paseoHome },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        const exited = once(child, "close");
        child.stdout?.setEncoding("utf8").on("data", (chunk: string) => {
          stdout += chunk;
        });
        child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
          stderr += chunk;
        });
        await expect
          .poll(() => stdout + stderr, { timeout: 15_000 })
          .toContain("Attached to agent");
        await expect
          .poll(() => stdout.trimEnd().split("\n").length)
          .toBeGreaterThanOrEqual(history.entries.length);
        expect(
          stdout
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ).toEqual(history.entries.map((entry) => entry.item));
        expect(stderr).toContain("Attached to agent");
        expect(history.entries.length).toBeGreaterThan(10);
        child.stdin?.end();
        const live = { type: "user_message", text: "live\nfragment" } satisfies AgentTimelineItem;
        await daemon.daemon.agentManager.appendTimelineItem(agent.id, live);
        await expect.poll(() => stdout, { timeout: 10_000 }).toContain(`${JSON.stringify(live)}\n`);
        child.kill("SIGINT");
        expect(await exited).toEqual([0, null]);
        expect(
          stdout
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ).toEqual([...history.entries.map((entry) => entry.item), live]);
      } finally {
        if (child?.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await once(child, "close");
        }
        await client.close();
        await daemon.close();
      }
    },
    120_000,
  );
});

it.each(["empty", "human", "history-pipe", "live-pipe"])(
  "attach child lifecycle: %s",
  async (mode) => {
    const daemon = await createTestPaseoDaemon();
    const client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    let child: ReturnType<typeof spawn> | undefined;
    try {
      await client.connect();
      const agent = await client.createAgent({ provider: "claude", cwd: daemon.paseoHome });
      const item = { type: "user_message", text: "human baseline" } satisfies AgentTimelineItem;
      if (mode === "human" || mode === "history-pipe")
        await daemon.daemon.agentManager.appendTimelineItem(agent.id, item);
      let stdout = "";
      let stderr = "";
      child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("../../index.ts", import.meta.url)),
          "--host",
          `127.0.0.1:${daemon.port}`,
          "attach",
          agent.id,
          ...(mode === "human" ? [] : ["--json"]),
        ],
        {
          env: { ...process.env, NODE_NO_WARNINGS: "1", PASEO_HOME: daemon.paseoHome },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const exited = once(child, "close");
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      if (mode === "history-pipe") child.stdout?.destroy();
      else {
        await expect
          .poll(
            () => {
              if (child?.exitCode !== null)
                throw new Error(`CLI exited before attachment: ${stderr}`);
              return mode === "human" ? stdout : stderr;
            },
            { timeout: 60_000 },
          )
          .toContain("Attached to agent");
        if (mode === "live-pipe") {
          child.stdout?.destroy();
          await daemon.daemon.agentManager.appendTimelineItem(agent.id, item);
        } else {
          if (mode === "empty") expect(stdout).toBe("");
          child.kill("SIGTERM");
        }
      }
      expect(await exited).toEqual([0, null]);
      if (mode === "human") {
        const short = agent.id.substring(0, 7);
        expect(stdout).toBe(
          `Fetching history for agent ${short}...\n(Press Ctrl+C to detach)\n\n\n[User] human baseline\nAttached to agent ${short}.\n\n\nDetaching from agent...\n`,
        );
        expect(stderr).toBe("");
      }
      expect(stderr).not.toContain("EPIPE");
    } finally {
      if (child?.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await once(child, "close");
      }
      await client.close();
      await daemon.close();
    }
  },
  120_000,
);
