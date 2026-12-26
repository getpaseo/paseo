import { afterEach, beforeEach, expect, test } from "vitest";
import type {
  AgentPermissionResponse,
  AgentSlashCommand,
  AgentStreamEvent,
} from "./agent/agent-sdk-types.js";
import { createTestAgentClients } from "./test-utils/fake-agent-client.js";
import { createTestPaseoDaemon, DaemonClient, type TestPaseoDaemon } from "./test-utils/index.js";

// What V8 throws when a message outgrows its maximum string length, without allocating 512 MB.
function toJSON(): never {
  throw new RangeError("Invalid string length");
}

let daemon: TestPaseoDaemon;
let client: DaemonClient;
let emitFromProvider: (event: AgentStreamEvent) => void;

beforeEach(async () => {
  const agentClients = createTestAgentClients();
  const { codex } = agentClients;
  const unserializableCommand: AgentSlashCommand & { toJSON(): never } = {
    name: "oversized",
    description: "",
    argumentHint: "",
    toJSON,
  };
  codex.listCommands = async () => [unserializableCommand];
  const createSession = codex.createSession.bind(codex);
  codex.createSession = async (config, launchContext) => {
    const session = await createSession(config, launchContext);
    const subscribe = session.subscribe.bind(session);
    session.subscribe = (listener) => {
      emitFromProvider = listener;
      return subscribe(listener);
    };
    return session;
  };
  daemon = await createTestPaseoDaemon({ agentClients });
  client = new DaemonClient({ url: `ws://127.0.0.1:${daemon.port}/ws` });
  await client.connect();
});

afterEach(async () => {
  await client.close();
  await daemon.close();
});

test("answers a request whose response cannot be serialized with a structured rpc_error", async () => {
  await expect(
    client.listCommands({
      agentId: "draft",
      draftConfig: { provider: "codex", cwd: daemon.workDir, model: "test-model" },
    }),
  ).rejects.toMatchObject({
    name: "DaemonRpcError",
    code: "response_serialization_failed",
    requestType: "list_commands_request",
    userMessage: "Response could not be serialized: Invalid string length",
  });
});

test("sends no rpc_error for an unserializable event that carries a request ID", async () => {
  const errors: unknown[] = [];
  client.on("rpc_error", (message) => errors.push(message.payload));
  const resolved: string[] = [];
  const events = client.observeEvents(["agent_permission_resolved"]);
  events.subscribe({
    snapshot: () => {},
    update: (message) => {
      if (message.type === "agent_permission_resolved") resolved.push(message.payload.requestId);
    },
  });
  await events.ready;
  await client.createAgent({ provider: "codex", cwd: daemon.workDir });
  const unserializableResolution: AgentPermissionResponse & { toJSON(): never } = {
    behavior: "allow",
    toJSON,
  };

  emitFromProvider({
    type: "permission_resolved",
    provider: "codex",
    requestId: "permission-unserializable",
    resolution: unserializableResolution,
  });
  // Frames arrive in order, so anything sent for the first event precedes the second one.
  emitFromProvider({
    type: "permission_resolved",
    provider: "codex",
    requestId: "permission-delivered",
    resolution: { behavior: "allow" },
  });

  await expect.poll(() => resolved, { timeout: 10_000 }).toEqual(["permission-delivered"]);
  expect(errors).toEqual([]);
});
