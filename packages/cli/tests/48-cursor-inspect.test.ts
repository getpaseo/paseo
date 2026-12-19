import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { connectToDaemon } from "../src/utils/client.ts";
import { createTempDirs, runPaseoCli, startTestDaemon } from "./helpers/test-daemon.ts";

const dirs = await createTempDirs();
await writeFile(
  join(dirs.paseoHome, "config.json"),
  JSON.stringify({
    version: 1,
    agents: {
      providers: {
        cursor: {
          extends: "acp",
          label: "Cursor",
          command: [process.execPath, join(import.meta.dirname, "helpers", "cursor-acp.cjs")],
        },
      },
    },
  }),
);

const daemon = await startTestDaemon(dirs);
try {
  async function runCli(args: string[]) {
    const result = await runPaseoCli(daemon, [...args, "--json"]);
    assert.equal(result.exitCode, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  async function startCursor(model?: string) {
    const { agentId } = await runCli([
      "run",
      "--provider",
      "cursor",
      "--no-wait",
      "--new-workspace",
      "local",
      ...(model ? ["--model", model] : []),
      "hello",
    ]);
    return agentId as string;
  }

  const autoAgent = await startCursor();
  const namedAgent = await startCursor("composer-2.5");
  const client = await connectToDaemon({ target: { kind: "instance", home: daemon.paseoHome } });
  try {
    const snapshot = await client.fetchAgent({ agentId: autoAgent });
    assert.equal(snapshot?.agent.runtimeInfo?.model, "default");
  } finally {
    await client.close();
  }

  const auto = await runCli(["inspect", autoAgent]);
  const quiet = await runPaseoCli(daemon, ["inspect", autoAgent.slice(0, 8), "-q"]);
  assert.equal(quiet.exitCode, 0, quiet.stderr);
  assert.equal(quiet.stdout, `${autoAgent}\n`);
  const named = await runCli(["inspect", namedAgent]);
  const agents = await runCli(["ls", "--global"]);
  function findProvider(agentId: string): string | undefined {
    return agents.find((agent: { id: string }) => agent.id === agentId)?.provider;
  }

  assert.deepEqual(
    {
      autoModel: auto.Model,
      autoProvider: findProvider(autoAgent),
      namedModel: named.Model,
      namedProvider: findProvider(namedAgent),
    },
    {
      autoModel: "default",
      autoProvider: "cursor/default",
      namedModel: "composer-2.5",
      namedProvider: "cursor/composer-2.5",
    },
  );
} finally {
  await daemon.stop();
}
