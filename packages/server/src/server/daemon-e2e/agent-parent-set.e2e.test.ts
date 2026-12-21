import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { expect, test } from "vitest";
import { createPaseoClient } from "@getpaseo/client";
import type { AgentSnapshotPayload, SessionOutboundMessage } from "@getpaseo/protocol/messages";
import { PARENT_AGENT_ID_LABEL, PARENT_SERVER_ID_LABEL } from "@getpaseo/protocol/agent-labels";

import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { DaemonClient } from "../test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const CREATED_AT = "2026-11-04T08:00:00.000Z";
const UPDATED_AT = "2026-11-04T09:00:00.000Z";

test("agent.parent.set attaches, reparents, rejects cycles, and round-trips with detach via real daemon and SDK", async () => {
  const fixture = seedFixture();
  let daemon: TestPaseoDaemon | null = null;
  let observer: DaemonClient | null = null;
  let sdkClient: ReturnType<typeof createPaseoClient> | null = null;

  try {
    daemon = await createTestPaseoDaemon({
      paseoHomeRoot: fixture.paseoHomeRoot,
      staticDir: fixture.staticDir,
      cleanup: false,
    });
    const url = `ws://127.0.0.1:${daemon.port}/ws`;
    observer = new DaemonClient({ url });
    await observer.connect();

    await expect
      .poll(() => observer?.getLastServerInfoMessage()?.features?.agentSetParent, {
        timeout: 10_000,
      })
      .toBe(true);
    const serverId = observer.getLastServerInfoMessage()?.serverId;
    expect(typeof serverId).toBe("string");

    const updates: AgentSnapshotPayload[] = [];
    observer.subscribeRawMessages((message: SessionOutboundMessage) => {
      if (message.type === "agent_update" && message.payload.kind === "upsert") {
        updates.push(message.payload.agent);
      }
    });
    await observer.fetchAgents({ filter: { includeBackground: true }, subscribe: {} });

    sdkClient = createPaseoClient({ url, autoConnect: false });
    await sdkClient.connect();

    // 1. Attach standalone agent to parent-a via high-level PaseoAgentHandle.setParent().
    await sdkClient.agents.ref("worker-1").setParent("parent-a");
    await expect
      .poll(() => updates.findLast((item) => item.id === "worker-1")?.labels, { timeout: 10_000 })
      .toEqual({
        [PARENT_AGENT_ID_LABEL]: "parent-a",
        [PARENT_SERVER_ID_LABEL]: serverId,
      });

    // 2. Reject direct cycle (attaching parent-a under worker-1).
    await expect(sdkClient.agents.ref("parent-a").setParent("worker-1")).rejects.toThrow(
      "would create a cycle",
    );

    // 3. Reject self-attachment.
    await expect(sdkClient.agents.ref("parent-a").setParent("parent-a")).rejects.toThrow(
      "Cannot attach an agent to itself",
    );

    // 4. Reparent worker-1 from parent-a to parent-b.
    await sdkClient.agents.ref("worker-1").setParent("parent-b");
    await expect
      .poll(() => updates.findLast((item) => item.id === "worker-1")?.labels, { timeout: 10_000 })
      .toEqual({
        [PARENT_AGENT_ID_LABEL]: "parent-b",
        [PARENT_SERVER_ID_LABEL]: serverId,
      });

    // 5. Detach clears both parent agent and parent server labels cleanly.
    await sdkClient.agents.ref("worker-1").detach();
    const detached = await observer.fetchAgent({ agentId: "worker-1" });
    expect(detached?.agent.labels).toEqual({});

    // 6. Re-attach back under parent-a after detach.
    await sdkClient.agents.ref("worker-1").setParent("parent-a");
    const fetched = await observer.fetchAgent({ agentId: "worker-1" });
    expect(fetched?.agent.labels).toEqual({
      [PARENT_AGENT_ID_LABEL]: "parent-a",
      [PARENT_SERVER_ID_LABEL]: serverId,
    });
  } finally {
    await sdkClient?.close().catch(() => undefined);
    await observer?.close().catch(() => undefined);
    await daemon?.close().catch(() => undefined);
    for (const target of fixture.cleanupPaths) removeTempDirSync(target);
  }
});

function seedFixture() {
  const root = createTempDirSync("agent-parent-set-");
  const cwd = path.join(root, "workspace");
  const paseoHomeRoot = path.join(root, "home");
  const staticDir = path.join(root, "static");
  mkdirSync(staticDir);
  mkdirSync(cwd);
  const paseoHome = path.join(paseoHomeRoot, ".paseo");
  const projectsDir = path.join(paseoHome, "projects");
  const agentsDir = path.join(paseoHome, "agents");
  mkdirSync(projectsDir, { recursive: true });
  mkdirSync(agentsDir, { recursive: true });

  writeJson(path.join(projectsDir, "projects.json"), [
    {
      projectId: "proj-1",
      rootPath: cwd,
      kind: "non_git",
      displayName: "proj-1",
      customName: null,
      createdAt: CREATED_AT,
      updatedAt: UPDATED_AT,
      archivedAt: null,
    },
  ]);
  writeJson(path.join(projectsDir, "workspaces.json"), [
    {
      workspaceId: "ws-1",
      projectId: "proj-1",
      cwd,
      kind: "directory",
      displayName: "ws-1",
      title: null,
      branch: null,
      baseBranch: null,
      createdAt: CREATED_AT,
      updatedAt: UPDATED_AT,
      archivedAt: null,
    },
  ]);

  const makeAgent = (id: string) => ({
    id,
    provider: "codex",
    cwd,
    workspaceId: "ws-1",
    createdAt: CREATED_AT,
    updatedAt: UPDATED_AT,
    lastActivityAt: UPDATED_AT,
    lastUserMessageAt: null,
    title: id,
    labels: {},
    lastStatus: "closed",
    lastModeId: "full-access",
    config: null,
    persistence: null,
  });

  writeJson(path.join(agentsDir, "parent-a.json"), makeAgent("parent-a"));
  writeJson(path.join(agentsDir, "parent-b.json"), makeAgent("parent-b"));
  writeJson(path.join(agentsDir, "worker-1.json"), makeAgent("worker-1"));

  return { paseoHomeRoot, staticDir, cleanupPaths: [root] };
}

function writeJson(filePath: string, value: unknown): void {
  writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}
