import { mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import pino from "pino";
import { expect, test } from "vitest";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";
import { createRealProviderClients, getRealProviderConfig } from "./real-provider-test-config.js";

function runtimePids(cwd: string): number[] {
  return readdirSync("/proc")
    .filter((entry) => /^\d+$/.test(entry))
    .flatMap((entry) => {
      try {
        if (readlinkSync(`/proc/${entry}/cwd`) !== cwd) return [];
        const comm = readFileSync(`/proc/${entry}/comm`, "utf8").trim();
        const args = readFileSync(`/proc/${entry}/cmdline`, "utf8").split("\0");
        return comm === "pi" ||
          comm === "omp" ||
          args[0] === "pi" ||
          args.some((arg, index) => arg === "--mode" && ["rpc", "rpc-ui"].includes(args[index + 1]))
          ? [Number(entry)]
          : [];
      } catch {
        return [];
      }
    });
}

async function waitForRunningTool(client: DaemonClient, agentId: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const timeline = await client.fetchAgentTimeline(agentId, {
      direction: "tail",
      limit: 0,
      projection: "canonical",
    });
    if (
      timeline.entries.some(({ item }) => item.type === "tool_call" && item.status === "running")
    ) {
      return;
    }
    await delay(250);
  }
  throw new Error("Provider did not start a tool within 60 seconds");
}

test.skipIf(process.platform !== "linux").each(["pi", "omp"] as const)(
  "Stop retires an unresponsive %s process and resumes the conversation",
  async (provider) => {
    const artifacts = path.resolve(import.meta.dirname, "../../../../../.artifacts");
    mkdirSync(artifacts, { recursive: true });
    const cwd = mkdtempSync(path.join(artifacts, "stop-runtime-"));
    const logger = pino({ level: "silent" });
    const daemon = await createTestPaseoDaemon({
      agentClients: createRealProviderClients([provider], logger),
      providerOverrides: { omp: { enabled: true } },
      logger,
    });
    const client = new DaemonClient({
      url: `ws://127.0.0.1:${daemon.port}/ws`,
      appVersion: "0.1.45",
    });
    let suspendedPid: number | undefined;
    try {
      await client.connect();
      await client.fetchAgents({ subscribe: {} });
      const agent = await client.createAgent({
        cwd,
        title: "Stop test",
        ...getRealProviderConfig(provider),
      });
      await client.sendMessage(
        agent.id,
        "Remember the marker PASEO_STOP_RESUME_3749. Reply with only OK.",
      );
      const initial = await client.waitForFinish(agent.id, 90_000);
      expect(initial.status, initial.error ?? undefined).toBe("idle");
      const sessionId = initial.final?.persistence?.sessionId;
      expect(sessionId).toBeTruthy();
      await client.sendMessage(
        agent.id,
        "Use your shell tool to run: sleep 90. Run this command now.",
      );
      await waitForRunningTool(client, agent.id);
      const pids = runtimePids(cwd);
      expect(pids).toHaveLength(1);
      const [pid] = pids;
      process.kill(pid, "SIGSTOP");
      suspendedPid = pid;

      await client.cancelAgent(agent.id);
      expect(runtimePids(cwd)).not.toContain(pid);
      suspendedPid = undefined;
      expect((await client.waitForFinish(agent.id, 20_000)).status).toBe("idle");
      await client.sendMessage(
        agent.id,
        "Reply with only the exact marker I asked you to remember.",
      );
      const followup = await client.waitForFinish(agent.id, 90_000);
      expect(followup.status, followup.error ?? undefined).toBe("idle");
      expect(followup.final?.persistence?.sessionId).toBe(sessionId);
      const timeline = await client.fetchAgentTimeline(agent.id, {
        direction: "tail",
        limit: 0,
        projection: "canonical",
      });
      const lastMessage = timeline.entries.findLast(
        ({ item }) => item.type === "assistant_message",
      )?.item;
      expect(lastMessage).toMatchObject({
        text: expect.stringContaining("PASEO_STOP_RESUME_3749"),
      });
    } finally {
      if (suspendedPid && runtimePids(cwd).includes(suspendedPid))
        process.kill(suspendedPid, "SIGCONT");
      await client.close().catch(() => undefined);
      await daemon.close();
      rmSync(cwd, { force: true, recursive: true });
    }
  },
  270_000,
);
