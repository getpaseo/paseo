import { fileURLToPath } from "node:url";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTempDirs, startTestDaemon } from "../../../tests/helpers/test-daemon.js";
import { spawnAttach, type AttachProcess } from "../../../tests/helpers/attach-process.js";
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

const TEST_TIMEOUT = 120_000;
// Node's child.kill("SIGINT") force-terminates the child on Windows, so graceful
// shutdown can only be asserted where the signal is delivered.
const itWhereSignalsAreDelivered = it.skipIf(process.platform === "win32");

function historyItem(entry: { item: unknown }): unknown {
  return entry.item;
}

function parseLines(output: string): unknown[] {
  return output
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line));
}

async function withAttachFixture(
  run: (fixture: {
    client: Awaited<ReturnType<typeof connectToDaemon>>;
    agentId: string;
    attach: (...args: string[]) => AttachProcess;
  }) => Promise<void>,
  options: { history?: string } = {},
) {
  if (!daemon) throw new Error("Missing test daemon");
  const host = `127.0.0.1:${daemon.port}`;
  const client = await connectToDaemon({ target: { kind: "endpoint", host } });
  const spawned: AttachProcess[] = [];
  try {
    const agent = await client.createAgent({ provider: "cursor", cwd: daemon.workDir });
    if (options.history) {
      await client.sendAgentMessage(agent.id, options.history);
      await client.waitForFinish(agent.id);
    }
    const paseoHome = daemon.paseoHome;
    const attach = (...args: string[]) => {
      const child = spawnAttach({
        host,
        paseoHome,
        args: args.map((arg) => (arg === "$id" ? agent.id : arg)),
      });
      spawned.push(child);
      return child;
    };
    await run({ client, agentId: agent.id, attach });
  } finally {
    await Promise.all(spawned.map((child) => child.dispose()));
    await client.close();
  }
}

describe("attach JSON selectors", () => {
  it.each([
    ["attach", "$id", "--json"],
    ["agent", "attach", "$id", "--json"],
    ["attach", "$id", "--format", "json"],
    ["agent", "attach", "$id", "--format", "json"],
    ["attach", "$id", "-o", "json"],
    ["--json", "attach", "$id"],
    ["--format", "json", "agent", "attach", "$id"],
    ["attach", "$id", "--json", "--format", "table"],
  ])(
    "prints saved history as JSON lines for %s",
    async (...args) => {
      await withAttachFixture(
        async ({ client, agentId, attach }) => {
          const history = await client.fetchAgentTimeline(agentId, {
            direction: "tail",
            limit: 200,
            projection: "projected",
          });
          const expected = history.entries.map(historyItem);
          const child = attach(...args);
          await child.waitForStderr("Attached to agent");
          expect(parseLines(child.stdout())).toEqual(expected);
        },
        { history: "hello\n한국어" },
      );
    },
    TEST_TIMEOUT,
  );
});

describe("attach JSON streaming", () => {
  it(
    "prints live items after history and sends notices to stderr",
    async () => {
      await withAttachFixture(async ({ client, agentId, attach }) => {
        const child = attach("attach", agentId, "--json");
        await child.waitForStderr("Attached to agent");
        await client.sendAgentMessage(agentId, "live\nfragment", { messageId: "live-fixture" });
        await child.waitForStdout("live\\nfragment");
        expect(parseLines(child.stdout())).toEqual([
          expect.objectContaining({ type: "user_message", text: "live\nfragment" }),
        ]);
        expect(child.stderr()).toContain("Fetching history");
      });
    },
    TEST_TIMEOUT,
  );

  it(
    "prints nothing on stdout when there is no history",
    async () => {
      await withAttachFixture(async ({ agentId, attach }) => {
        const child = attach("attach", agentId, "--json");
        await child.waitForStderr("Attached to agent");
        expect(child.stdout()).toBe("");
      });
    },
    TEST_TIMEOUT,
  );
});

describe("attach shutdown", () => {
  itWhereSignalsAreDelivered(
    "detaches cleanly on SIGINT",
    async () => {
      await withAttachFixture(async ({ agentId, attach }) => {
        const child = attach("attach", agentId, "--json");
        await child.waitForStderr("Attached to agent");
        child.signal("SIGINT");
        expect(await child.exited).toEqual([0, null]);
        expect(child.stderr()).toContain("Detaching from agent");
      });
    },
    TEST_TIMEOUT,
  );

  itWhereSignalsAreDelivered(
    "detaches cleanly on SIGTERM",
    async () => {
      await withAttachFixture(async ({ agentId, attach }) => {
        const child = attach("attach", agentId, "--json");
        await child.waitForStderr("Attached to agent");
        child.signal("SIGTERM");
        expect(await child.exited).toEqual([0, null]);
      });
    },
    TEST_TIMEOUT,
  );

  it(
    "exits cleanly when stdout closes during live output",
    async () => {
      await withAttachFixture(async ({ client, agentId, attach }) => {
        const child = attach("attach", agentId, "--json");
        await child.waitForStderr("Attached to agent");
        child.closeStdoutReader();
        await client.sendAgentMessage(agentId, "live pipe");
        expect(await child.exited).toEqual([0, null]);
        expect(child.stderr()).not.toContain("EPIPE");
      });
    },
    TEST_TIMEOUT,
  );

  it(
    "exits cleanly when stdout closes during history",
    async () => {
      await withAttachFixture(
        async ({ agentId, attach }) => {
          const child = attach("attach", agentId, "--json");
          child.closeStdoutReader();
          expect(await child.exited).toEqual([0, null]);
          expect(child.stderr()).not.toContain("EPIPE");
        },
        { history: "history pipe" },
      );
    },
    TEST_TIMEOUT,
  );
});

describe("attach human output", () => {
  itWhereSignalsAreDelivered(
    "keeps plain text on stdout and nothing on stderr",
    async () => {
      await withAttachFixture(
        async ({ agentId, attach }) => {
          const child = attach("attach", agentId);
          await child.waitForStdout("Attached to agent");
          child.signal("SIGTERM");
          expect(await child.exited).toEqual([0, null]);
          const short = agentId.substring(0, 7);
          expect(child.stdout()).toBe(
            `Fetching history for agent ${short}...\n(Press Ctrl+C to detach)\n\n\n[User] human baseline\nAttached to agent ${short}.\n\n\nDetaching from agent...\n`,
          );
          expect(child.stderr()).toBe("");
        },
        { history: "human baseline" },
      );
    },
    TEST_TIMEOUT,
  );
});
