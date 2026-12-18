import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { expect, test } from "vitest";
import type { AgentSession, AgentStreamEvent } from "../agent/agent-sdk-types.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

test("provider subagent archive persists across restart, preserves timeline descriptor, clears on resume, and emits remove to legacy clients", async () => {
  const artifactRoot = path.resolve(".artifacts");
  mkdirSync(artifactRoot, { recursive: true });
  const cwd = mkdtempSync(path.join(artifactRoot, "provider-subagent-archive-"));
  const paseoHomeRoot = path.join(cwd, "home");
  const workDir = path.join(cwd, "static");

  const listeners = new Set<(event: AgentStreamEvent) => void>();
  const pushSessionEvent = (event: AgentStreamEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };
  const wrapSession = (session: AgentSession): AgentSession => {
    const origSubscribe = session.subscribe.bind(session);
    session.subscribe = (listener) => {
      listeners.add(listener);
      const unsub = origSubscribe(listener);
      return () => {
        listeners.delete(listener);
        unsub();
      };
    };
    return session;
  };
  const createProvider = () => {
    const client = createTestAgentClient("claude");
    const origCreate = client.createSession.bind(client);
    const origResume = client.resumeSession.bind(client);
    client.createSession = async (...args): Promise<AgentSession> =>
      wrapSession(await origCreate(...args));
    client.resumeSession = async (...args): Promise<AgentSession> =>
      wrapSession(await origResume(...args));
    return client;
  };

  let daemon: Awaited<ReturnType<typeof createTestPaseoDaemon>> | undefined;
  let capable: DaemonClient | undefined;
  let legacy: DaemonClient | undefined;

  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot,
      workDir,
      pluginsEnabled: false,
      cleanup: false,
      agentClients: { claude: createProvider() },
    });

    const url = `ws://127.0.0.1:${daemon.port}/ws`;
    capable = new DaemonClient({
      url,
      capabilities: { [CLIENT_CAPS.providerSubagentArchive]: true },
    });
    legacy = new DaemonClient({
      url,
      capabilities: { [CLIENT_CAPS.providerSubagentArchive]: false },
    });
    await Promise.all([capable.connect(), legacy.connect()]);

    expect(capable.getLastServerInfoMessage()?.features?.providerSubagentArchive).toBe(true);

    const capableUpdates: Array<
      Extract<SessionOutboundMessage, { type: "agent.provider_subagents.update" }>["payload"]
    > = [];
    const legacyUpdates: Array<
      Extract<SessionOutboundMessage, { type: "agent.provider_subagents.update" }>["payload"]
    > = [];

    capable.subscribeRawMessages((msg) => {
      if (msg.type === "agent.provider_subagents.update") capableUpdates.push(msg.payload);
    });
    legacy.subscribeRawMessages((msg) => {
      if (msg.type === "agent.provider_subagents.update") legacyUpdates.push(msg.payload);
    });
    await Promise.all([
      capable.observeEvents(["agent.provider_subagents.update"]).ready,
      legacy.observeEvents(["agent.provider_subagents.update"]).ready,
    ]);

    const parent = await capable.createAgent({ config: { provider: "claude", cwd } });
    // Ensure a turn ran so parent has history & persistence.
    await capable.sendMessage(parent.id, "spawn subagents");
    await capable.waitForFinish(parent.id, 10_000);

    pushSessionEvent({
      type: "provider_subagent",
      provider: "claude",
      event: {
        type: "upsert",
        id: "child-finished",
        title: "Researcher",
        status: "completed",
        timestamp: "2026-12-16T01:00:00.000Z",
      },
    });
    pushSessionEvent({
      type: "provider_subagent",
      provider: "claude",
      event: {
        type: "timeline",
        id: "child-finished",
        item: { type: "assistant_message", text: "Subagent findings" },
        timestamp: "2026-12-16T01:00:01.000Z",
      },
    });
    pushSessionEvent({
      type: "provider_subagent",
      provider: "claude",
      event: {
        type: "upsert",
        id: "child-running",
        title: "Worker",
        status: "running",
        timestamp: "2026-12-16T01:00:02.000Z",
      },
    });

    await expect
      .poll(async () =>
        (await capable!.listProviderSubagents(parent.id)).subagents.map((s) => s.id),
      )
      .toEqual(["child-finished", "child-running"]);

    capableUpdates.length = 0;
    legacyUpdates.length = 0;

    const archiveResult = await capable.archiveProviderSubagents(parent.id);
    expect(archiveResult.archived).toEqual([
      { subagentId: "child-finished", archivedAt: expect.any(String) },
    ]);
    expect(archiveResult.skippedIds).toEqual(["child-running"]);
    const archivedAt = archiveResult.archived[0]!.archivedAt;

    // Capable client gets upsert(archivedAt), legacy client gets remove.
    await expect.poll(() => capableUpdates.length).toBe(1);
    await expect.poll(() => legacyUpdates.length).toBe(1);
    expect(capableUpdates[0]).toMatchObject({
      kind: "upsert",
      subagent: { id: "child-finished", archivedAt },
    });
    expect(legacyUpdates[0]).toMatchObject({
      kind: "remove",
      parentAgentId: parent.id,
      subagentId: "child-finished",
    });

    // Default list omits archived; includeArchived returns it; timeline.get preserves descriptor.
    expect((await capable.listProviderSubagents(parent.id)).subagents.map((s) => s.id)).toEqual([
      "child-running",
    ]);
    expect(
      (await capable.listProviderSubagents(parent.id, { includeArchived: true })).subagents.map(
        (s) => ({ id: s.id, archivedAt: s.archivedAt }),
      ),
    ).toEqual([
      { id: "child-finished", archivedAt },
      { id: "child-running", archivedAt: null },
    ]);
    const timelineResp = await capable.fetchProviderSubagentTimeline(parent.id, "child-finished");
    expect(timelineResp.descriptor).toMatchObject({
      id: "child-finished",
      title: "Researcher",
      archivedAt,
    });
    expect(timelineResp.rows).toHaveLength(1);

    // Restart daemon and confirm archivedAt persists in SQLite.
    await Promise.all([capable.close(), legacy.close()]);
    await daemon.close();
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot,
      workDir,
      pluginsEnabled: false,
      cleanup: false,
      agentClients: { claude: createProvider() },
    });
    const restartedClient = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
    capable = restartedClient;
    legacy = undefined;
    await restartedClient.connect();

    expect(
      (await restartedClient.listProviderSubagents(parent.id)).subagents.map((s) => s.id),
    ).toEqual(["child-running"]);
    const afterRestartTimeline = await restartedClient.fetchProviderSubagentTimeline(
      parent.id,
      "child-finished",
    );
    expect(afterRestartTimeline.descriptor).toMatchObject({
      id: "child-finished",
      archivedAt,
    });

    // Load parent runtime and simulate provider resuming child-finished as "running".
    await restartedClient.sendMessage(parent.id, "wake up");
    await restartedClient.waitForFinish(parent.id, 10_000);
    pushSessionEvent({
      type: "provider_subagent",
      provider: "claude",
      event: {
        type: "upsert",
        id: "child-finished",
        status: "running",
        timestamp: "2026-12-16T03:00:00.000Z",
      },
    });
    await expect
      .poll(async () =>
        (await restartedClient.listProviderSubagents(parent.id)).subagents.map((s) => s.id),
      )
      .toContain("child-finished");
  } finally {
    await Promise.all([capable?.close(), legacy?.close()]);
    await daemon?.close();
    rmSync(cwd, { force: true, recursive: true });
  }
}, 45_000);
