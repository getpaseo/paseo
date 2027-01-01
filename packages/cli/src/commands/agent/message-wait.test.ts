import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type {
  AgentSnapshotPayload,
  SessionInboundMessage,
  SessionOutboundMessage,
  WorkspaceDescriptorPayload,
} from "@getpaseo/protocol/messages";
import { expect, onTestFinished, test, vi } from "vitest";
import { WebSocketServer } from "ws";
import { createCliForArgv } from "../../cli.js";

const agentId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "wks_cli_message_wait";
const timestamp = "2027-01-01T00:00:00.000Z";

/** A CLI-owned host that answers the wire requests used by wait and run. */
async function startHost() {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-cli-message-wait-"));
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1", path: "/ws" });
  vi.stubEnv("PASEO_HOME", home);
  vi.stubEnv("PASEO_AGENT_ID", undefined);
  vi.stubEnv("PASEO_WORKSPACE_ID", undefined);
  onTestFinished(async () => {
    for (const socket of server.clients) socket.terminate();
    const closed = once(server, "close");
    server.close();
    await closed;
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");

  const workspace: WorkspaceDescriptorPayload = {
    id: workspaceId,
    projectId: null,
    projectDisplayName: null,
    projectRootPath: null,
    workspaceDirectory: home,
    projectKind: null,
    workspaceKind: "directory",
    name: "CLI message wait",
    archivingAt: null,
    status: "done",
    statusEnteredAt: null,
    activityAt: null,
    scripts: [],
  };
  const agent: AgentSnapshotPayload = {
    id: agentId,
    workspaceId,
    provider: "claude",
    cwd: home,
    model: null,
    status: "running",
    createdAt: timestamp,
    updatedAt: timestamp,
    lastUserMessageAt: timestamp,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: false,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: "CLI message wait",
    labels: {},
  };
  const requests: SessionInboundMessage[] = [];
  server.on("connection", (socket) => {
    const reply = (message: SessionOutboundMessage) =>
      socket.send(JSON.stringify({ type: "session", message }));
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        type: string;
        message?: SessionInboundMessage;
      };
      if (frame.type === "hello") {
        reply({
          type: "status",
          payload: {
            status: "server_info",
            serverId: "srv_cli_message_wait",
            features: {
              agentMessageWait: true,
              creationLifecycle: true,
              workspaceMultiplicity: true,
            },
          },
        });
        return;
      }
      const request = frame.message;
      if (!request) return;
      requests.push(request);
      switch (request.type) {
        case "agent.message.wait.request":
          reply({
            type: "agent.message.wait.response",
            payload: {
              requestId: request.requestId,
              agentId,
              messageId: request.messageId,
              turnId: "turn-first",
              status: "completed",
              reply: "The keyed reply.",
              sharedTurn: false,
              permission: null,
              error: null,
            },
          });
          break;
        case "fetch_workspaces_request":
          reply({
            type: "fetch_workspaces_response",
            payload: {
              requestId: request.requestId,
              entries: [workspace],
              emptyProjects: [],
              pageInfo: { nextCursor: null, prevCursor: null, hasMore: false },
            },
          });
          break;
        case "agent.create.request":
          reply({
            type: "agent.create.response",
            payload: { requestId: request.requestId, agent, error: null },
          });
          break;
        default:
          socket.close(1002, request.type);
      }
    });
  });
  return { host: `127.0.0.1:${address.port}`, requests };
}

async function runJson(host: string, args: string[]) {
  const argv = ["--host", host, ...args, "--json"];
  const cli = (await createCliForArgv(argv)).exitOverride();
  let output = "";
  const stdout = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
    output += String(chunk);
    return true;
  });
  const exit = vi.spyOn(process, "exit").mockImplementation((code) => {
    throw new Error(`CLI tried to exit with code ${code}`);
  });
  try {
    await cli.parseAsync(argv, { from: "user" });
  } finally {
    stdout.mockRestore();
    exit.mockRestore();
  }
  return JSON.parse(output);
}

test("wait --message-id --json collects the specified reply", async () => {
  const { host, requests } = await startHost();
  const result = await runJson(host, [
    "wait",
    agentId,
    "--message-id",
    "first-prompt",
    "--timeout",
    "10",
  ]);
  expect(requests).toContainEqual(
    expect.objectContaining({
      type: "agent.message.wait.request",
      agentId,
      messageId: "first-prompt",
      timeoutMs: 10_000,
    }),
  );
  expect(result).toMatchObject({
    agentId,
    messageId: "first-prompt",
    status: "completed",
    reply: "The keyed reply.",
  });
}, 30_000);

test("run --no-wait --json returns the initial prompt's generated message ID", async () => {
  const { host, requests } = await startHost();
  const prompt = "Respond with exactly: First reply.";
  const result = await runJson(host, [
    "run",
    "--no-wait",
    "--workspace",
    workspaceId,
    "--provider",
    "claude",
    prompt,
  ]);
  const create = requests.find((request) => request.type === "agent.create.request");
  expect(create).toMatchObject({
    workspaceId,
    initialPrompt: prompt,
    clientMessageId: expect.any(String),
  });
  expect(result).toMatchObject({
    agentId,
    messageId: create?.clientMessageId,
  });
}, 30_000);
