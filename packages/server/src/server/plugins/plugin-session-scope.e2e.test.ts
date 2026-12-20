import { mkdir, symlink, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { WebSocket } from "ws";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { hashDaemonPassword } from "../auth.js";
import { resolveDaemonVersion } from "../daemon-version.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { createTestPaseoDaemon } from "../test-utils/paseo-daemon.js";

const VERSION = resolveDaemonVersion(import.meta.url);
let nextClientSeq = 1;

async function writePlugin(id: string, source: string): Promise<string> {
  const dir = await createTempDir(`paseo-${id}-`);
  await writeFile(
    path.join(dir, "paseo-plugin.json"),
    JSON.stringify({ id, requirements: { paseo: `>=${VERSION}` } }),
  );
  await writeFile(path.join(dir, "index.server.ts"), source);
  return dir;
}

async function waitFor<T>(
  fn: () => Promise<T> | T,
  predicate: (value: T) => boolean,
  timeoutMs = 8_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (predicate(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error("Timed out waiting for condition");
}

function makeClient(
  url: string,
  extra?: Partial<ConstructorParameters<typeof DaemonClient>[0]>,
): DaemonClient {
  return new DaemonClient({
    url,
    clientId: `clid_session_scope_e2e_${nextClientSeq++}`,
    appVersion: VERSION,
    reconnect: { enabled: false },
    ...extra,
  });
}

function makeOwnerClient(ownerEndpoint: string): DaemonClient {
  return makeClient("ws://localhost/ws", {
    webSocketFactory: () =>
      new WebSocket("ws://localhost/ws", {
        createConnection: () => connect(ownerEndpoint),
      }) as unknown as globalThis.WebSocket,
  });
}

async function sendRpcExpectDenied(
  ws: WebSocket,
  message: Record<string, unknown>,
  label: string,
): Promise<void> {
  const requestId = `req_${nextClientSeq++}`;
  const response = await new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Timed out waiting for rpc_error on ${label}`));
    }, 5_000);
    const onMessage = (raw: WebSocket.RawData) => {
      const parsed = JSON.parse(raw.toString()) as {
        type?: string;
        message?: { type?: string; payload?: Record<string, unknown> };
      };
      const inner = parsed.type === "session" ? parsed.message : parsed;
      if (inner?.payload?.requestId !== requestId) return;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolve(inner as Record<string, unknown>);
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({ type: "session", message: { ...message, requestId } }));
  });
  expect(response.type, label).toBe("rpc_error");
  expect((response.payload as { code?: string }).code, label).toBe("access_denied");
}

test("daemon-enforced SessionScope isolates projects, workspaces, agents, terminals, files, HTTP downloads, ctx.paseo, and live setScope", async () => {
  const root = await createTempDir("paseo-scope-e2e-");
  const dirA = path.join(root, "dirA");
  const dirASibling = path.join(root, "dirA-evil");
  const dirB = path.join(root, "dirB");
  const subDirA = path.join(dirA, "sub");
  await Promise.all([
    mkdir(subDirA, { recursive: true }),
    mkdir(dirASibling, { recursive: true }),
    mkdir(dirB, { recursive: true }),
  ]);
  await writeFile(path.join(dirA, "hello.txt"), "hello from A");
  await writeFile(path.join(dirASibling, "secret.txt"), "evil sibling secret");
  await writeFile(path.join(dirB, "secret.txt"), "secret from B");
  await symlink(dirB, path.join(dirA, "escape-to-b"));

  const authDir = await writePlugin(
    "scope-auth",
    `import { defineRpc } from "@getpaseo/plugin";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";

const deniedEvents: Array<{ operation: string; reason: string }> = [];
const getDenied = defineRpc({
  name: "denied",
  permissions: ["daemon.manage"],
  input: z.object({}),
  output: z.object({ events: z.array(z.object({ operation: z.string(), reason: z.string() })) }),
});
const listViaCtx = defineRpc({
  name: "list-via-ctx",
  permissions: ["workspace.read"],
  input: z.object({}),
  output: z.object({
    projectIds: z.array(z.string()),
    workspaceIds: z.array(z.string()),
    agentIds: z.array(z.string()),
  }),
});
const probeScope = defineRpc({
  name: "probe",
  permissions: ["workspace.read"],
  input: z.object({}),
  output: z.object({ sessionId: z.string().nullable(), scope: z.any() }),
});

export default function contribute(server: PluginServerContext) {
  server.registerAccessAuthenticator({
    id: "scope-idp",
    async authenticate(conn) {
      if (conn.auth?.payload?.token === "alice") {
        return {
          type: "authenticated",
          identity: {
            type: "external",
            provider: "oidc",
            subject: "alice",
            label: "Alice",
            permissions: ["daemon.read", "workspace.read", "workspace.write", "workspace.manage"],
          },
          scope: { pathPrefixes: [${JSON.stringify(dirA)}, ${JSON.stringify(dirB)}] },
          sessionMetadata: { user: "alice" },
        };
      }
      return { type: "abstain" };
    },
  });
  server.addHook("access.denied.after", async (event) => {
    deniedEvents.push({ operation: event.operation, reason: event.reason });
  });
  server.handle(getDenied, async () => ({ events: [...deniedEvents] }));
  server.handle(probeScope, async (_input, ctx) => ({
    sessionId: ctx.origin.sessionId ?? null,
    scope: ctx.origin.sessionMetadata ?? null,
  }));
  server.handle(listViaCtx, async (_input, ctx) => {
    const projects = await ctx.paseo.projects.list();
    const workspaces = await ctx.paseo.workspaces.list();
    const agents = await ctx.paseo.agents.list();
    return {
      projectIds: projects.projects.map((p) => p.projectId),
      workspaceIds: workspaces.entries.map((w) => w.id),
      agentIds: agents.entries.map((a) => a.agent.id),
    };
  });
  return () => {};
}`,
  );

  // Second plugin narrows Alice monotonically to dirA; a second handler tries to widen back to dirB (MUST fail to widen).
  const narrowDir = await writePlugin(
    "z-scope-narrow",
    `import type { PluginServerContext } from "@getpaseo/plugin/server";
export default function contribute(server: PluginServerContext) {
  server.addHook("access.admit.before", async ({ request }) => {
    if (request.sessionMetadata?.user === "alice") {
      return { type: "allow", scope: { pathPrefixes: [${JSON.stringify(dirA)}] } };
    }
  });
  server.addHook("access.admit.before", async ({ request }) => {
    if (request.sessionMetadata?.user === "alice") {
      // Attempted widening MUST be discarded by monotonic intersection.
      return { type: "allow", scope: { pathPrefixes: [${JSON.stringify(dirA)}, ${JSON.stringify(dirB)}] } };
    }
  });
  return () => {};
}`,
  );

  const daemon = await createTestPaseoDaemon({
    daemonVersion: VERSION,
    pluginsEnabled: true,
    auth: { password: hashDaemonPassword("owner-pw") },
    agentClients: {
      claude: createTestAgentClient("claude"),
    },
    plugins: {
      "scope-auth": { source: "directory", path: authDir, enabled: true },
      "z-scope-narrow": { source: "directory", path: narrowDir, enabled: true },
    },
  });
  const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
  const httpBase = `http://127.0.0.1:${daemon.port}`;
  const owner = makeOwnerClient(daemon.ownerEndpoint!);
  let aliceWs!: WebSocket;
  const alice = makeClient(wsUrl, {
    pluginAuth: { payload: { token: "alice" } },
    webSocketFactory: (url) => {
      aliceWs = new WebSocket(url);
      return aliceWs as unknown as globalThis.WebSocket;
    },
  });

  try {
    await owner.connect();
    const addedA = await owner.addProject(dirA);
    const addedB = await owner.addProject(dirB);
    const projectAId = addedA.project.projectId;
    const projectBId = addedB.project.projectId;
    const wsA = await owner.createWorkspace({
      source: { kind: "directory", path: dirA, projectId: projectAId },
      title: "WS A",
    });
    const wsB = await owner.createWorkspace({
      source: { kind: "directory", path: dirB, projectId: projectBId },
      title: "WS B",
    });
    const agentA = await owner.createAgent({
      workspaceId: wsA.workspace.id,
      provider: "claude",
      cwd: dirA,
    });
    const agentB = await owner.createAgent({
      workspaceId: wsB.workspace.id,
      provider: "claude",
      cwd: dirB,
    });
    const termA = await owner.createTerminal(dirA, "Term A", undefined, {
      workspaceId: wsA.workspace.id,
    });
    const termB = await owner.createTerminal(dirB, "Term B", undefined, {
      workspaceId: wsB.workspace.id,
    });
    expect(termA && termB).toBeTruthy();

    await alice.connect();
    const probe = (await alice.invokePluginRpc("scope-auth", "probe", {})) as {
      sessionId: string;
    };
    const aliceSessionId = probe.sessionId;
    expect(aliceSessionId).toBeTruthy();

    // Owner sees both A and B; Alice sees only A across all list endpoints.
    const ownerProjects = await owner.listProjects();
    expect(ownerProjects.projects.map((p) => p.projectId)).toEqual(
      expect.arrayContaining([projectAId, projectBId]),
    );
    const aliceProjects = await alice.listProjects();
    expect(aliceProjects.projects.map((p) => p.projectId)).toEqual([projectAId]);

    const aliceWorkspaces = await alice.fetchWorkspaces({});
    expect(aliceWorkspaces.entries.map((w) => w.id)).toEqual([wsA.workspace.id]);

    const aliceAgents = await alice.fetchAgents({});
    expect(aliceAgents.entries.map((a) => a.agent.id)).toEqual([agentA.id]);

    const aliceTerminals = await alice.listTerminals();
    expect(aliceTerminals.terminals.map((t) => t.id)).toEqual([termA.terminal!.id]);

    // Collaborator-callable plugin RPC ctx.paseo inherits Alice's SessionScope.
    const viaCtx = (await alice.invokePluginRpc("scope-auth", "list-via-ctx", {})) as {
      projectIds: string[];
      workspaceIds: string[];
      agentIds: string[];
    };
    expect(viaCtx.projectIds).toEqual([projectAId]);
    expect(viaCtx.workspaceIds).toEqual([wsA.workspace.id]);
    expect(viaCtx.agentIds).toEqual([agentA.id]);

    // Direct read/mutate/create on B, traversal, sibling prefix, and symlink escape are ALL denied.
    await sendRpcExpectDenied(
      aliceWs,
      { type: "project.rename.request", projectId: projectBId, customName: "Hacked" },
      "project.rename B",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "fetch_workspace_request", workspaceId: wsB.workspace.id },
      "fetch_workspace B",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "archive_workspace_request", workspaceId: wsB.workspace.id },
      "archive_workspace B",
    );
    await sendRpcExpectDenied(
      aliceWs,
      {
        type: "workspace.create.request",
        source: { kind: "directory", path: dirB, projectId: projectBId },
      },
      "workspace.create B",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "fetch_agent_request", agentId: agentB.id },
      "fetch_agent B",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "send_agent_message_request", agentId: agentB.id, text: "hi" },
      "send_agent_message B",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "kill_terminal_request", terminalId: termB.terminal!.id },
      "kill_terminal B",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "file_explorer_request", cwd: dirB, mode: "file", path: "secret.txt" },
      "file_explorer dirB",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "file_explorer_request", cwd: dirA, mode: "file", path: "../dirB/secret.txt" },
      "file_explorer traversal",
    );
    await sendRpcExpectDenied(
      aliceWs,
      { type: "file_explorer_request", cwd: dirASibling, mode: "file", path: "secret.txt" },
      "file_explorer sibling prefix",
    );
    await sendRpcExpectDenied(
      aliceWs,
      {
        type: "file_explorer_request",
        cwd: dirA,
        mode: "file",
        path: "escape-to-b/secret.txt",
      },
      "file_explorer symlink escape",
    );
    // Alice cannot widen her own scope via set_scope RPC.
    await sendRpcExpectDenied(
      aliceWs,
      { type: "access.session.set_scope.request", sessionId: aliceSessionId, scope: null },
      "alice self set_scope",
    );

    // Outbound broadcasts for B MUST never reach Alice.
    const aliceSawB: string[] = [];
    const onAliceBroadcast = (raw: WebSocket.RawData) => {
      const text = raw.toString();
      if (
        text.includes(wsB.workspace.id) ||
        text.includes(agentB.id) ||
        text.includes(termB.terminal!.id)
      ) {
        aliceSawB.push(text);
      }
    };
    aliceWs.on("message", onAliceBroadcast);
    const eventsSub = alice.observeEvents([
      "project.update",
      "agent_attention_required",
      "terminal_attention_required",
    ]);
    const wsSub = alice.observeWorkspaces();
    const agentsSub = alice.observeAgents();
    await Promise.all([eventsSub.ready, wsSub.ready, agentsSub.ready]);
    await owner.setWorkspaceTitle(wsB.workspace.id, "WS B Secret Update");
    await owner.createTerminal(dirB, "Term B2", undefined, { workspaceId: wsB.workspace.id });
    await new Promise((resolve) => setTimeout(resolve, 200));
    aliceWs.off("message", onAliceBroadcast);
    await Promise.all([
      eventsSub.release().catch(() => undefined),
      wsSub.release().catch(() => undefined),
      agentsSub.release().catch(() => undefined),
    ]);
    expect(aliceSawB).toEqual([]);

    // HTTP download token works while in scope, then fails with 403 immediately after live setScope narrows it out.
    const token1 = await alice.requestDownloadToken(dirA, "hello.txt");
    const res1 = await fetch(
      `${httpBase}/api/files/download?token=${encodeURIComponent(token1.token)}`,
    );
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe("hello from A");

    const token2 = await alice.requestDownloadToken(dirA, "hello.txt");

    // Live file watch subscription in dirA is torn down when setScope narrows to subDirA.
    const fileUpdates: string[] = [];
    const sub = await alice.subscribeFile({ cwd: dirA, path: "hello.txt" }, (version) => {
      fileUpdates.push(JSON.stringify(version));
    });

    const updated = await owner.setAccessSessionScope(aliceSessionId, {
      projectIds: [],
      workspaceIds: [],
      pathPrefixes: [subDirA],
    });
    expect(updated).toMatchObject({
      sessionId: aliceSessionId,
      updated: true,
      scope: { projectIds: [], workspaceIds: [], pathPrefixes: [subDirA] },
    });

    // Existing HTTP download token is now rejected because live scope no longer allows dirA/hello.txt.
    const res2 = await fetch(
      `${httpBase}/api/files/download?token=${encodeURIComponent(token2.token)}`,
    );
    expect(res2.status).toBe(403);

    // Modifying dirA/hello.txt produces NO update for Alice, and direct reads in dirA are now denied.
    await writeFile(path.join(dirA, "hello.txt"), "updated secret");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(sub.initial.status).toBe("ready");
    expect(fileUpdates).toEqual([]);
    await sub.unsubscribe().catch(() => undefined);

    await sendRpcExpectDenied(
      aliceWs,
      { type: "file_explorer_request", cwd: dirA, mode: "file", path: "hello.txt" },
      "file_explorer dirA after narrow",
    );

    // ctx.paseo immediately reflects the live narrowed scope without reconnecting.
    const viaCtxAfter = (await alice.invokePluginRpc("scope-auth", "list-via-ctx", {})) as {
      projectIds: string[];
      workspaceIds: string[];
      agentIds: string[];
    };
    expect(viaCtxAfter).toEqual({ projectIds: [], workspaceIds: [], agentIds: [] });

    // access.denied.after audit hook captured denials.
    await waitFor(
      async () =>
        (
          (await owner.invokePluginRpc("scope-auth", "denied", {})) as {
            events: Array<{ operation: string }>;
          }
        ).events,
      (events) => events.some((event) => event.operation === "file_explorer_request"),
    );
  } finally {
    await alice.close().catch(() => undefined);
    await owner.close().catch(() => undefined);
    await daemon.close();
  }
}, 45_000);
