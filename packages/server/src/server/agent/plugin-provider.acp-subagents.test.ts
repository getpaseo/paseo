import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { runAcpProvider } from "@getpaseo/plugin/server/acp";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "./agent-manager.js";
import { PluginAgentClientRegistry } from "./plugin-provider.js";
import { readAllAgentTimelineItems } from "./timeline/testing.js";

const FAKE_ACP_V1_DAEMON_SCRIPT = `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const stateFile = process.argv[2];
const rl = readline.createInterface({ input: process.stdin });
let nextReqId = 1;
const pending = new Map();

function send(msg) {
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\\n");
}

function request(method, params) {
  const id = nextReqId++;
  return new Promise((resolve) => {
    pending.set(id, resolve);
    send({ id, method, params });
  });
}

function readState() {
  if (!fs.existsSync(stateFile)) return { nextId: 1, sessions: {} };
  return JSON.parse(fs.readFileSync(stateFile, "utf8"));
}

function writeState(state) {
  fs.writeFileSync(stateFile, JSON.stringify(state));
}

function promptText(params) {
  const blocks = Array.isArray(params?.prompt) ? params.prompt : [];
  return blocks.map((b) => (b && b.type === "text" ? b.text : "")).join("");
}

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id !== undefined && !msg.method) {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg.result);
    }
    return;
  }

  if (msg.method === "initialize") {
    send({
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} } },
      },
    });
    return;
  }

  if (msg.method === "session/list") {
    send({
      id: msg.id,
      result: {
        sessions: [
          {
            sessionId: "shared-native-root",
            cwd: msg.params?.cwd ?? process.cwd(),
            title: "Shared root",
            updatedAt: "2027-01-01T12:00:00.000Z",
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    // Both concurrent ACP subprocesses intentionally return the exact same native sessionId
    // to prove root-scoped child namespaces prevent cross-root leakage even on identical IDs.
    send({ id: msg.id, result: { sessionId: "shared-native-root" } });
    return;
  }

  if (msg.method === "session/load") {
    const sessionId = msg.params.sessionId;
    // Replay the historical worker subagent on resume.
    send({
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "subagent_update",
          sessionId: "worker",
          title: "Delegated worker",
          state: { state: "idle", stopReason: "end_turn" },
        },
      },
    });
    send({
      method: "session/update",
      params: {
        sessionId: "worker",
        update: {
          sessionUpdate: "agent_message_chunk",
          messageId: "w-before",
          content: { type: "text", text: "A:before-resume" },
        },
      },
    });
    send({ id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const text = promptText(msg.params);

    if (text.startsWith("root-a-initial")) {
      // Early session tool call referencing "worker" BEFORE subagent_update arrives.
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "spawn-a",
            title: "Run worker",
            status: "in_progress",
            content: [{ type: "session", sessionId: "worker" }],
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "worker",
            title: "Delegated worker",
            state: { state: "running" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: "worker",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-a",
            title: "Run check",
            kind: "execute",
            status: "pending",
            rawInput: { command: "echo worker-a" },
          },
        },
      });
      const perm = await request("session/request_permission", {
        sessionId: "worker",
        toolCall: { toolCallId: "cmd-a", title: "Run check", kind: "execute" },
        options: [
          { optionId: "allow-once", name: "Allow", kind: "allow_once" },
          { optionId: "reject-once", name: "Deny", kind: "reject_once" },
        ],
      });
      if (perm?.outcome?.outcome !== "selected" || perm?.outcome?.optionId !== "allow-once") {
        throw new Error("Expected selected allow-once permission, got: " + JSON.stringify(perm));
      }
      send({
        method: "session/update",
        params: {
          sessionId: "worker",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-a",
            status: "completed",
            rawOutput: { optionId: perm.outcome.optionId },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: "worker",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "w-before",
            content: { type: "text", text: "A:before-resume" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "worker",
            state: { state: "idle", stopReason: "end_turn" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "spawn-a",
            status: "completed",
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "root-a-done" },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("root-b-initial")) {
      // Second concurrent root announces the exact same native child ID "worker".
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "worker",
            title: "Root B worker",
            state: { state: "running" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: "worker",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "B:isolated" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "worker",
            state: { state: "idle", stopReason: "end_turn" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "root-b-done" },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    if (text.startsWith("root-a-resumed")) {
      // After resume, the same native child "worker" continues on its existing timeline.
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "worker",
            state: { state: "running" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId: "worker",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "w-after",
            content: { type: "text", text: "A:after-resume" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "subagent_update",
            sessionId: "worker",
            state: { state: "idle", stopReason: "end_turn" },
          },
        },
      });
      send({
        method: "session/update",
        params: {
          sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "root-a-resumed-done" },
          },
        },
      });
      send({ id: msg.id, result: { stopReason: "end_turn" } });
      return;
    }

    send({ id: msg.id, result: { stopReason: "end_turn" } });
    return;
  }

  if (msg.method === "session/close") {
    send({ id: msg.id, result: {} });
  }
});
`;

describe("ACP v1 plugin subagents through PluginAgentClient + AgentManager", () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await createTempDir("paseo-plugin-acp-subagents-e2e-");
  });

  afterEach(async () => {
    await removeTempDir(tempDir);
  });

  test("isolates concurrent roots with the same child ID, approves child permission, links early tool refs, and preserves child identity across resume", async () => {
    const scriptPath = path.join(tempDir, "fake-acp-daemon.mjs");
    const stateFile = path.join(tempDir, "acp-state.json");
    const workspaceDir = path.join(tempDir, "workspace");
    await mkdir(workspaceDir, { recursive: true });
    await writeFile(scriptPath, FAKE_ACP_V1_DAEMON_SCRIPT, "utf8");

    const logger = createTestLogger();
    const storage = new AgentStorage(path.join(tempDir, "agents"), logger);
    const providerId = "fake-acp-v1-plugin";
    const makeRegistration = () =>
      runAcpProvider({
        id: providerId,
        label: "Fake ACP v1 Plugin",
        command: [process.execPath, scriptPath, stateFile],
      });

    const plugins1 = new PluginAgentClientRegistry(logger);
    plugins1.replace([makeRegistration()]);
    const manager1 = new AgentManager({
      clients: plugins1.clients(),
      registry: storage,
      logger,
    });

    try {
      const agentA = await manager1.createAgent(
        { provider: providerId, cwd: workspaceDir },
        undefined,
        { workspaceId: undefined },
      );
      const agentB = await manager1.createAgent(
        { provider: providerId, cwd: workspaceDir },
        undefined,
        { workspaceId: undefined },
      );

      const approvedPermissions: string[] = [];
      const unsubscribe = manager1.subscribe((event) => {
        if (
          event.type === "agent_stream" &&
          event.agentId === agentA.id &&
          event.event.type === "permission_requested"
        ) {
          approvedPermissions.push(event.event.request.id);
          void manager1.respondToPermission(agentA.id, event.event.request.id, {
            behavior: "allow",
            selectedActionId: "allow-once",
          });
        }
      });

      const [resA, resB] = await Promise.all([
        manager1.runAgent(agentA.id, "root-a-initial"),
        manager1.runAgent(agentB.id, "root-b-initial"),
      ]);
      unsubscribe();

      expect(resA.finalText).toBe("root-a-done");
      expect(resB.finalText).toBe("root-b-done");
      expect(approvedPermissions).toHaveLength(1);

      // Listing sessions must return the exact same providerHandleId as newly created root handles
      // so Import deduplication recognizes existing conversations instead of duplicating them.
      const listed = await plugins1.clients()[providerId]!.listImportableSessions?.({
        cwd: workspaceDir,
      });
      expect(listed).toEqual([
        expect.objectContaining({
          providerHandleId: agentA.persistence?.sessionId,
          cwd: workspaceDir,
        }),
      ]);
      expect(agentB.persistence?.sessionId).toBe(agentA.persistence?.sessionId);

      // Both concurrent roots have distinct persistent child IDs even though both ACP subprocesses
      // returned the exact same native root sessionId ("shared-native-root") and childId ("worker").
      const subagentsA = await manager1.listProviderSubagents(agentA.id);
      const subagentsB = await manager1.listProviderSubagents(agentB.id);
      expect(subagentsA).toHaveLength(1);
      expect(subagentsB).toHaveLength(1);
      const workerAId = subagentsA[0]!.id;
      const workerBId = subagentsB[0]!.id;
      expect(JSON.parse(workerAId)).toEqual([expect.any(String), "worker"]);
      expect(JSON.parse(workerBId)).toEqual([expect.any(String), "worker"]);
      expect(workerAId).not.toBe(workerBId);

      // Early session tool call on root A carries the exact persisted child ID matching subagentsA[0].id.
      const rootATimeline = await readAllAgentTimelineItems(manager1, agentA.id);
      expect(rootATimeline).toContainEqual(
        expect.objectContaining({
          type: "tool_call",
          callId: "spawn-a",
          detail: expect.objectContaining({ type: "sub_agent", childSessionId: workerAId }),
        }),
      );

      const workerATimelineBefore = await manager1.fetchProviderSubagentTimeline(
        agentA.id,
        workerAId,
      );
      const workerBTimeline = await manager1.fetchProviderSubagentTimeline(agentB.id, workerBId);
      expect(
        workerATimelineBefore.rows
          .filter((e) => e.item.type === "assistant_message")
          .map((e) => (e.item.type === "assistant_message" ? e.item.text : "")),
      ).toEqual(["A:before-resume"]);
      expect(
        workerBTimeline.rows
          .filter((e) => e.item.type === "assistant_message")
          .map((e) => (e.item.type === "assistant_message" ? e.item.text : "")),
      ).toEqual(["B:isolated"]);

      // Reload agent A via PluginAgentClient.resumeSession (mints a fresh boundary UUID on openSession)
      // while agent B remains open on the same provider connection.
      await manager1.reloadAgentSession(agentA.id);
      const resumed = await manager1.runAgent(agentA.id, "root-a-resumed");
      expect(resumed.finalText).toBe("root-a-resumed-done");

      // Persisted child identity stayed identical across resume (still 1 child, no UUID drift).
      const subagentsAfterResume = await manager1.listProviderSubagents(agentA.id);
      expect(subagentsAfterResume.map((s) => s.id)).toEqual([workerAId]);

      // Both pre-resume and post-resume activity live on the single child timeline with zero duplicate replay.
      const workerATimelineAfter = await manager1.fetchProviderSubagentTimeline(
        agentA.id,
        workerAId,
      );
      const assistantTexts = workerATimelineAfter.rows
        .filter((e) => e.item.type === "assistant_message")
        .map((e) => (e.item.type === "assistant_message" ? e.item.text : ""));
      expect(assistantTexts).toEqual(["A:before-resume", "A:after-resume"]);

      // Agent B's child timeline stayed completely isolated.
      const workerBTimelineAfter = await manager1.fetchProviderSubagentTimeline(
        agentB.id,
        workerBId,
      );
      expect(
        workerBTimelineAfter.rows
          .filter((e) => e.item.type === "assistant_message")
          .map((e) => (e.item.type === "assistant_message" ? e.item.text : "")),
      ).toEqual(["B:isolated"]);

      await manager1.closeAgent(agentA.id);
      await manager1.closeAgent(agentB.id);
    } finally {
      await plugins1.shutdown();
    }
  });
});
