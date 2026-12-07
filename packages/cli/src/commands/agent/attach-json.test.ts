import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTempDirs, startTestDaemon } from "../../../tests/helpers/test-daemon.js";
import { connectToDaemon } from "../../utils/client.js";

let daemon: Awaited<ReturnType<typeof startTestDaemon>> | undefined;

beforeAll(async () => {
  const dirs = await createTempDirs();
  const provider = fileURLToPath(new URL("../../../tests/helpers/cursor-acp.cjs", import.meta.url));
  await writeFile(
    join(dirs.paseoHome, "config.json"),
    JSON.stringify({
      version: 1,
      agents: {
        providers: {
          cursor: { extends: "acp", label: "Cursor", command: [process.execPath, provider] },
        },
      },
    }),
  );
  daemon = await startTestDaemon(dirs);
}, 45_000);

afterAll(async () => daemon?.stop());

async function connectToFixture() {
  if (!daemon) throw new Error("Missing test daemon");
  const host = `127.0.0.1:${daemon.port}`;
  const client = await connectToDaemon({ target: { kind: "endpoint", host } });
  return { client, host, workDir: daemon.workDir, paseoHome: daemon.paseoHome };
}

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
      const { client, host, workDir, paseoHome } = await connectToFixture();
      let child: ReturnType<typeof spawn> | undefined;
      try {
        const agent = await client.createAgent({ provider: "cursor", cwd: workDir });
        await client.sendAgentMessage(agent.id, "hello\n한국어");
        await client.waitForFinish(agent.id);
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
            host,
            ...args.map((arg) => (arg === "$id" ? agent.id : arg)),
            ...(args.includes("$id") ? [] : [agent.id]),
          ],
          {
            env: { ...process.env, NODE_NO_WARNINGS: "1", PASEO_HOME: paseoHome },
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
        expect(history.entries[0]?.item).toMatchObject({
          type: "user_message",
          text: "hello\n한국어",
        });
        child.stdin?.end();
        await client.sendAgentMessage(agent.id, "live\nfragment", { messageId: "live-fixture" });
        await expect.poll(() => stdout, { timeout: 10_000 }).toContain("live\\nfragment");
        child.kill("SIGINT");
        expect(await exited).toEqual([0, null]);
        expect(
          stdout
            .trimEnd()
            .split("\n")
            .map((line) => JSON.parse(line)),
        ).toEqual([
          ...history.entries.map((entry) => entry.item),
          expect.objectContaining({ type: "user_message", text: "live\nfragment" }),
        ]);
      } finally {
        if (child?.exitCode === null && child.signalCode === null) {
          child.kill("SIGTERM");
          await once(child, "close");
        }
        await client.close();
      }
    },
    120_000,
  );
});

it.each(["empty", "human", "history-pipe", "live-pipe"])(
  "attach child lifecycle: %s",
  async (mode) => {
    const { client, host, workDir, paseoHome } = await connectToFixture();
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const agent = await client.createAgent({ provider: "cursor", cwd: workDir });
      if (mode === "human" || mode === "history-pipe") {
        await client.sendAgentMessage(agent.id, "human baseline");
        await client.waitForFinish(agent.id);
      }
      let stdout = "";
      let stderr = "";
      child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          fileURLToPath(new URL("../../index.ts", import.meta.url)),
          "--host",
          host,
          "attach",
          agent.id,
          ...(mode === "human" ? [] : ["--json"]),
        ],
        {
          env: { ...process.env, NODE_NO_WARNINGS: "1", PASEO_HOME: paseoHome },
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
          await client.sendAgentMessage(agent.id, "live pipe");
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
    }
  },
  120_000,
);
