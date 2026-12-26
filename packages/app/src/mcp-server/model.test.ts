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
  constructor(
    private readonly features: { mcpServer?: boolean; mcpServerOAuth?: boolean } = {
      mcpServer: true,
      mcpServerOAuth: true,
    },
    private readonly permissions?: DaemonPermission[],
  ) {}
  getLastServerInfoMessage() {
    return { features: this.features, permissions: this.permissions };
  }
  observeMcpServerStatus() {
    return this.status;
  }
  observeMcpServerAccess() {
    this.accessRequested = true;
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
  const listeners = new Set<() => void>();
  return {
    getClient: () => client,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    connect(next: FakeClient | null) {
      client = next;
      for (const listener of listeners) listener();
    },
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

  it("keeps cached status and access across offline -> online reconnect without flashing loading", async () => {
    const before = new FakeClient();
    const host = fakeHost(before);
    const model = createMcpServerModel(host);
    const stop = model.subscribe(() => {});

    const status = fakeStatus({ enabled: true });
    const credential = fakeCredential();
    before.status.snapshot({ status });
    before.access.snapshot({ credentials: [credential], approvals: [] });

    // Disconnect: lastServerInfoMessage becomes null (or client becomes null).
    host.connect(null);
    expect(model.getSnapshot()).toEqual({
      host: "offline",
      last: {
        signIn: true,
        status: { kind: "ready", value: status },
        access: { kind: "ready", value: { credentials: [credential], approvals: [] } },
        prompt: null,
      },
    });
    await expect(model.configure({ enabled: false })).rejects.toThrow("The host is not connected.");

    // Reconnect: stays ready with previous snapshot until the new subscription emits.
    const after = new FakeClient();
    host.connect(after);
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "ready", value: { enabled: true } },
      access: { kind: "ready", value: { credentials: [credential], approvals: [] } },
    });

    const refreshed = fakeStatus({ enabled: false });
    after.status.snapshot({ status: refreshed });
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "ready", value: { enabled: false } },
    });
    stop();
  });
});
