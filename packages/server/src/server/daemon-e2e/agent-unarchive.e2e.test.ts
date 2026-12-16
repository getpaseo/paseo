import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import type { AgentProvider } from "../agent/agent-sdk-types.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("unarchiveAgent restores an archived agent without close/respawn/history-reload, is idempotent, and lazy-resumes across providers", async () => {
  const artifactRoot = path.resolve(".artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const cwd = mkdtempSync(path.join(artifactRoot, "agent-unarchive-"));

  const metrics: Record<
    string,
    {
      createCalls: number;
      resumeCalls: number;
      closeCalls: number;
      historyCalls: number;
      nativeArchiveCalls: number;
      nativeUnarchiveCalls: number;
      prompts: string[];
    }
  > = {};

  function createTrackedProvider(provider: AgentProvider, withNativeArchive: boolean) {
    const stat = {
      createCalls: 0,
      resumeCalls: 0,
      closeCalls: 0,
      historyCalls: 0,
      nativeArchiveCalls: 0,
      nativeUnarchiveCalls: 0,
      prompts: [] as string[],
    };
    metrics[provider] = stat;
    let nativelyArchived = false;
    const base = createTestAgentClient(provider, {
      onStartTurn(prompt) {
        stat.prompts.push(typeof prompt === "string" ? prompt : JSON.stringify(prompt));
      },
      async closeSession() {
        stat.closeCalls += 1;
      },
    });
    const originalCreate = base.createSession.bind(base);
    const originalResume = base.resumeSession.bind(base);
    base.createSession = async (...args) => {
      stat.createCalls += 1;
      return originalCreate(...args);
    };
    base.resumeSession = async (...args) => {
      if (withNativeArchive && nativelyArchived) {
        throw new Error(`${provider} session is still natively archived`);
      }
      stat.resumeCalls += 1;
      return originalResume(...args);
    };
    if (withNativeArchive) {
      base.archiveNativeSession = async () => {
        stat.nativeArchiveCalls += 1;
        nativelyArchived = true;
      };
      base.unarchiveNativeSession = async () => {
        stat.nativeUnarchiveCalls += 1;
        nativelyArchived = false;
      };
    }
    return base;
  }

  let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  let client: DaemonClient | undefined;
  let observer: DaemonClient | undefined;

  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: path.join(cwd, "home"),
      workDir: path.join(cwd, "static"),
      pluginsEnabled: false,
      agentClients: {
        codex: createTrackedProvider("codex", true),
        claude: createTrackedProvider("claude", false),
        opencode: createTrackedProvider("opencode", true),
      },
    });

    const url = `ws://127.0.0.1:${daemon.port}/ws`;
    client = new DaemonClient({ url });
    observer = new DaemonClient({ url });
    await Promise.all([client.connect(), observer.connect()]);

    expect(client.getLastServerInfoMessage()?.features?.unarchiveAgent).toBe(true);

    // Unknown agent returns an error.
    await expect(client.unarchiveAgent("00000000-0000-4000-8000-000000000404")).rejects.toThrow(
      /unknown agent/i,
    );

    const providers: Array<{ provider: "codex" | "claude" | "opencode"; nativeArchive: boolean }> =
      [
        { provider: "codex", nativeArchive: true },
        { provider: "claude", nativeArchive: false },
        { provider: "opencode", nativeArchive: true },
      ];

    for (const { provider, nativeArchive } of providers) {
      const stat = metrics[provider]!;
      const created = await client.createAgent({
        config: { provider, cwd },
      });

      // Idempotent on already-active agent: no close, no respawn, no native archive call.
      await client.unarchiveAgent(created.id);
      expect(stat.closeCalls).toBe(0);
      expect(stat.resumeCalls).toBe(0);

      // Run turn 1 so persistence handle is recorded, then archive.
      await client.sendMessage(created.id, `turn-1-${provider}`);
      await client.waitForFinish(created.id, 10_000);
      await client.archiveAgent(created.id);
      expect(stat.closeCalls).toBe(1);
      expect(stat.nativeArchiveCalls).toBe(nativeArchive ? 1 : 0);

      const observedUpdates: Array<{ kind: string; archivedAt?: string | null; status?: string }> =
        [];
      await observer.fetchAgents({ subscribe: {} });
      const unsub = observer.subscribeRawMessages((message) => {
        if (message.type !== "agent_update") return;
        const payload = message.payload;
        if (payload.kind === "upsert" && payload.agent.id === created.id) {
          observedUpdates.push({
            kind: "upsert",
            archivedAt: payload.agent.archivedAt,
            status: payload.agent.status,
          });
        } else if (payload.kind === "remove" && payload.agentId === created.id) {
          observedUpdates.push({ kind: "remove" });
        }
      });

      // Lightweight unarchive: no closeAgentRuntime, no resumeSession/createSession respawn.
      await client.unarchiveAgent(created.id);
      expect(stat.closeCalls).toBe(1);
      expect(stat.resumeCalls).toBe(0);
      expect(stat.createCalls).toBe(1);
      expect(stat.nativeUnarchiveCalls).toBe(nativeArchive ? 1 : 0);

      await expect
        .poll(() =>
          observedUpdates.some(
            (u) => u.kind === "upsert" && u.archivedAt === null && u.status === "closed",
          ),
        )
        .toBe(true);
      unsub();

      // Idempotent when called again on now-active closed agent.
      await client.unarchiveAgent(created.id);
      expect(stat.closeCalls).toBe(1);
      expect(stat.resumeCalls).toBe(0);
      expect(stat.nativeUnarchiveCalls).toBe(nativeArchive ? 1 : 0);

      // Follow-up prompt cleanly lazy-resumes without refresh_agent_request.
      await client.sendMessage(created.id, `turn-2-${provider}`);
      await client.waitForFinish(created.id, 10_000);
      expect(stat.resumeCalls).toBe(1);
      expect(stat.prompts).toEqual([`turn-1-${provider}`, `turn-2-${provider}`]);
    }
  } finally {
    await Promise.all([client?.close(), observer?.close()]);
    await daemon?.close();
    rmSync(cwd, { force: true, recursive: true });
  }
}, 30_000);
