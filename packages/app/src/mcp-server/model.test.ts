import { describe, expect, it } from "vitest";
import type {
  DaemonPermission,
  McpServerAccess,
  McpServerApproval,
  McpServerStatus,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  createMcpServerModel,
  type McpServerClient,
  type McpServerConfigPatch,
  type McpServerObservation,
} from "./model";
import { fakeApproval, fakeCredential, fakeStatus } from "./test-fixtures";

type Observer<Snapshot> = Parameters<McpServerObservation<Snapshot>["subscribe"]>[0];

/** A daemon subscription the test drives by hand. */
class FakeObservation<Snapshot> implements McpServerObservation<Snapshot> {
  observer: Observer<Snapshot> | null = null;
  released = false;
  subscribe(observer: Observer<Snapshot>) {
    this.observer = observer;
    return () => {
      this.observer = null;
    };
  }
  async release() {
    this.released = true;
  }
  snapshot(value: Snapshot) {
    this.observer?.snapshot(value);
  }
  update(message: SessionOutboundMessage) {
    this.observer?.update(message);
  }
  fail(error: Error) {
    this.observer?.error?.(error);
  }
}

class FakeClient implements McpServerClient {
  status = new FakeObservation<{ status: McpServerStatus }>();
  access = new FakeObservation<McpServerAccess>();
  configs: unknown[] = [];
  decisions: unknown[] = [];
  accessRequested = false;
  serverInfoCleared = false;
  throwOnObserveStatus: Error | null = null;
  throwOnObserveAccess: Error | null = null;
  constructor(
    private readonly features: { mcpServer?: boolean; mcpServerOAuth?: boolean } = {
      mcpServer: true,
      mcpServerOAuth: true,
    },
    private readonly permissions?: DaemonPermission[],
    private readonly identity?: {
      serverId?: string;
      accountId?: string | null;
      credentialId?: string | null;
    },
  ) {}
  getLastServerInfoMessage() {
    if (this.serverInfoCleared) return null;
    return {
      ...(this.identity?.serverId ? { serverId: this.identity.serverId } : {}),
      features: this.features,
      permissions: this.permissions,
      ...(this.identity?.accountId ? { currentAccount: { id: this.identity.accountId } } : {}),
      ...(this.identity?.credentialId !== undefined
        ? { currentCredentialId: this.identity.credentialId }
        : {}),
    };
  }
  observeMcpServerStatus() {
    if (this.throwOnObserveStatus) throw this.throwOnObserveStatus;
    return this.status;
  }
  observeMcpServerAccess() {
    this.accessRequested = true;
    if (this.throwOnObserveAccess) throw this.throwOnObserveAccess;
    return this.access;
  }
  async configureMcpServer(patch: McpServerConfigPatch) {
    this.configs.push(patch);
    const base = fakeStatus();
    return {
      ...base,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.auth ? { auth: { ...base.auth, ...patch.auth } } : {}),
    };
  }
  async listTunnelProviders() {
    return { providers: [] };
  }
  async createMcpServerToken(): Promise<never> {
    throw new Error("not used");
  }
  async revokeMcpServerCredential() {
    return true;
  }
  async decideMcpServerApproval(
    input:
      | { approvalId: string; decision: "approve"; permissions: DaemonPermission[] }
      | { approvalId: string; decision: "deny" },
  ) {
    this.decisions.push(input);
  }
  async createMcpServerApprovalCode() {
    return { code: "ABCDE-FGHJK", expiresAt: "2026-01-01T00:10:00.000Z" };
  }
}

function accessChanged(approvals: McpServerApproval[]): SessionOutboundMessage {
  return {
    type: "mcp_server.access.changed",
    payload: { subscriptionId: "sub-access", credentials: [], approvals },
  };
}

function fakeHost(initial: FakeClient | null) {
  let client = initial;
  let present = true;
  let epoch = initial ? 1 : 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  return {
    hasHost: () => present,
    getClient: () => client,
    getConnectionEpoch: () => epoch,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connect(next: FakeClient | null) {
      present = true;
      client = next;
      if (next) epoch += 1;
      notify();
    },
    remove() {
      present = false;
      client = null;
      notify();
    },
    notify,
  };
}

describe("MCP Server model", () => {
  it("reports an offline host and a host too old for MCP Server", () => {
    const host = fakeHost(null);
    const model = createMcpServerModel(host);
    const stop = model.subscribe(() => {});
    expect(model.getSnapshot()).toEqual({ host: "offline" });

    host.connect(new FakeClient({}));
    expect(model.getSnapshot()).toEqual({ host: "unsupported" });
    stop();
  });

  it("never asks for access when this device cannot manage it", () => {
    const client = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["daemon.read"]);
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    client.status.snapshot({ status: fakeStatus() });
    expect(client.accessRequested).toBe(false);
    expect(client.access.observer).toBeNull();
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "ready" },
      access: { kind: "forbidden" },
    });
    stop();
  });

  it("asks for access when this device may manage it", () => {
    const client = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"]);
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    expect(client.accessRequested).toBe(true);
    expect(client.access.observer).not.toBeNull();
    expect(model.getSnapshot()).toMatchObject({ access: { kind: "loading" } });
    stop();
  });

  it("follows status and access from snapshot through changes", () => {
    const client = new FakeClient();
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "loading" },
      access: { kind: "loading" },
    });

    client.status.snapshot({ status: fakeStatus({ enabled: false }) });
    client.access.snapshot({ credentials: [], approvals: [] });
    client.status.update({
      type: "mcp_server.status.changed",
      payload: { subscriptionId: "sub-status", status: fakeStatus({ enabled: true }) },
    });
    const credential = fakeCredential();
    client.access.update({
      type: "mcp_server.access.changed",
      payload: { subscriptionId: "sub-access", credentials: [credential] },
    });
    expect(model.getSnapshot()).toMatchObject({
      status: { kind: "ready", value: { enabled: true } },
      access: { kind: "ready", value: { credentials: [credential], approvals: [] } },
    });
    stop();
  });

  it("treats a host from before sign-in as tokens only, with nothing waiting", () => {
    const client = new FakeClient({ mcpServer: true });
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    // That host's access snapshot has no approvals field.
    client.access.snapshot({ credentials: [] });
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      signIn: false,
      access: { kind: "ready", value: { credentials: [], approvals: [] } },
      prompt: null,
    });
    stop();
  });

  it("prompts for each waiting sign-in until the owner decides, closes, or it expires", () => {
    const client = new FakeClient();
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    const first = fakeApproval("first");
    const second = fakeApproval("second");
    client.access.snapshot({ credentials: [], approvals: [first, second] });
    const prompt = () => {
      const state = model.getSnapshot();
      return state.host === "online" ? (state.prompt?.id ?? null) : "not online";
    };
    expect(prompt()).toBe("first");

    model.dismissPrompt("first");
    expect(prompt()).toBe("second");
    model.dismissPrompt("second");
    expect(prompt()).toBeNull();

    // Reopening one from settings shows that one, not the oldest.
    model.reviewApproval("second");
    expect(prompt()).toBe("second");

    client.access.update(accessChanged([first]));
    expect(prompt()).toBeNull();
    client.access.update(accessChanged([]));
    expect(prompt()).toBeNull();
    stop();
  });

  it("sends the chosen permissions with an approval", async () => {
    const client = new FakeClient();
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    await model.approve("a1", ["daemon.read", "workspace.read"]);
    await model.deny("a2");
    expect(client.decisions).toEqual([
      { approvalId: "a1", decision: "approve", permissions: ["daemon.read", "workspace.read"] },
      { approvalId: "a2", decision: "deny" },
    ]);
    stop();
  });

  it("keeps status when this device may not manage access", () => {
    const client = new FakeClient();
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    client.status.snapshot({ status: fakeStatus({ enabled: true }) });
    client.access.fail(new Error("Permission denied"));
    expect(model.getSnapshot()).toMatchObject({
      status: { kind: "ready" },
      access: { kind: "error", message: "Permission denied" },
      prompt: null,
    });
    stop();
  });

  it("sends auth config patches", async () => {
    const client = new FakeClient();
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    await model.configure({ auth: { bearerTokens: false, defaultPermissions: ["daemon.read"] } });
    expect(client.configs).toEqual([
      { auth: { bearerTokens: false, defaultPermissions: ["daemon.read"] } },
    ]);
    stop();
  });

  it("drops the old host's subscriptions on reconnect and after the last listener leaves", () => {
    const before = new FakeClient();
    const host = fakeHost(before);
    const model = createMcpServerModel(host);
    const stop = model.subscribe(() => {});
    const after = new FakeClient();
    host.connect(after);
    expect(before.status.released).toBe(true);
    expect(before.access.released).toBe(true);

    before.status.snapshot({ status: fakeStatus({ enabled: true }) });
    expect(model.getSnapshot()).toMatchObject({ status: { kind: "loading" } });

    stop();
    expect(after.status.released).toBe(true);
    expect(after.access.released).toBe(true);
  });

  it("refuses commands while the host is offline", async () => {
    const model = createMcpServerModel(fakeHost(null));
    const stop = model.subscribe(() => {});
    await expect(model.configure({ enabled: true })).rejects.toThrow("The host is not connected.");
    stop();
  });

  it("retains cached status and access across transient disconnect without popping stale approval prompts on reconnect", async () => {
    const first = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-alice",
      credentialId: "cred-a",
    });
    const host = fakeHost(first);
    const model = createMcpServerModel(host);
    const stop = model.subscribe(() => {});

    const status = fakeStatus({ enabled: true });
    const credential = fakeCredential();
    const staleApproval = fakeApproval("approval-stale");
    first.status.snapshot({ status });
    first.access.snapshot({ credentials: [credential], approvals: [staleApproval] });
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      prompt: staleApproval,
    });

    // Transient disconnect clears serverInfo on the same client.
    first.serverInfoCleared = true;
    host.notify();

    expect(model.getSnapshot()).toEqual({
      host: "offline",
      retained: {
        signIn: true,
        status: { kind: "ready", value: status },
        access: { kind: "ready", value: { credentials: [credential], approvals: [staleApproval] } },
      },
    });
    await expect(model.configure({ enabled: false })).rejects.toThrow("The host is not connected.");

    // Reconnect as the same account keeps retained status/access visible, but holds prompt at null
    // even after a fresh status snapshot arrives, until fresh access arrives on the new connection.
    const second = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-alice",
      credentialId: "cred-a",
    });
    host.connect(second);
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "ready", value: status },
      access: { kind: "ready", value: { credentials: [credential], approvals: [staleApproval] } },
      prompt: null,
    });

    const refreshedStatus = fakeStatus({ enabled: false });
    second.status.snapshot({ status: refreshedStatus });
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "ready", value: refreshedStatus },
      prompt: null,
    });

    // Fresh access confirms the old approval expired and a new one arrived.
    const freshApproval = fakeApproval("approval-fresh");
    second.access.snapshot({ credentials: [credential], approvals: [freshApproval] });
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      prompt: freshApproval,
    });
    stop();
  });

  it("clears retained state on host removal (even while already offline)", () => {
    const client = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-alice",
    });
    const host = fakeHost(client);
    const model = createMcpServerModel(host);
    const stop = model.subscribe(() => {});

    client.status.snapshot({ status: fakeStatus() });
    client.access.snapshot({ credentials: [fakeCredential()], approvals: [fakeApproval("a1")] });

    host.connect(null);
    expect(model.getSnapshot()).toMatchObject({
      host: "offline",
      retained: { status: { kind: "ready" } },
    });

    host.remove();
    expect(model.getSnapshot()).toEqual({ host: "offline" });
    stop();
  });

  it("clears previous account state and never flashes a stale prompt when the signed-in account changes on reconnect", () => {
    const alice = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-alice",
      credentialId: "cred-alice",
    });
    const host = fakeHost(alice);
    const model = createMcpServerModel(host);
    const stop = model.subscribe(() => {});

    alice.status.snapshot({ status: fakeStatus({ enabled: true }) });
    alice.access.snapshot({
      credentials: [fakeCredential({ label: "Alice token" })],
      approvals: [fakeApproval("alice-approval")],
    });

    host.connect(null);
    expect(model.getSnapshot()).toMatchObject({
      host: "offline",
      retained: { status: { kind: "ready" } },
    });

    const bob = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-bob",
      credentialId: "cred-bob",
    });
    host.connect(bob);

    expect(model.getSnapshot()).toEqual({
      host: "online",
      signIn: true,
      status: { kind: "loading" },
      access: { kind: "loading" },
      prompt: null,
    });
    stop();
  });

  it("does not lock in a stale retained snapshot as live when observe() throws on reconnect", async () => {
    const first = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-alice",
    });
    const host = fakeHost(first);
    const model = createMcpServerModel(host);
    const stop = model.subscribe(() => {});

    first.status.snapshot({ status: fakeStatus({ enabled: true }) });
    first.access.snapshot({
      credentials: [fakeCredential()],
      approvals: [fakeApproval("stale-approval")],
    });
    host.connect(null);

    const broken = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-alice",
    });
    broken.throwOnObserveAccess = new Error("Connection closed during handshake");
    host.connect(broken);

    // Partial status subscription created before access threw must be released.
    expect(broken.status.released).toBe(true);
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "error", message: "Connection closed during handshake" },
      access: { kind: "error", message: "Connection closed during handshake" },
      prompt: null,
    });
    await expect(model.configure({ enabled: false })).rejects.toThrow("The host is not connected.");

    // A subsequent healthy reconnect recovers cleanly.
    const healthy = new FakeClient({ mcpServer: true, mcpServerOAuth: true }, ["access.manage"], {
      serverId: "srv-1",
      accountId: "acc-alice",
    });
    host.connect(healthy);
    healthy.status.snapshot({ status: fakeStatus({ enabled: false }) });
    healthy.access.snapshot({ credentials: [], approvals: [] });
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "ready", value: fakeStatus({ enabled: false }) },
      access: { kind: "ready", value: { credentials: [], approvals: [] } },
      prompt: null,
    });
    stop();
  });
});
