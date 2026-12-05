import { describe, expect, it } from "vitest";
import type {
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
import { fakeApproval, fakeStatus } from "./test-fixtures";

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
  decisions: unknown[] = [];
  configs: unknown[] = [];
  constructor(private readonly features: { mcpServer?: boolean } = { mcpServer: true }) {}
  getLastServerInfoMessage() {
    return { features: this.features };
  }
  observeMcpServerStatus() {
    return this.status;
  }
  observeMcpServerAccess() {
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
  async decideMcpServerApproval(input: unknown) {
    this.decisions.push(input);
  }
  async createMcpServerApprovalCode(): Promise<never> {
    throw new Error("not used");
  }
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

function accessChanged(approvals: McpServerApproval[]): SessionOutboundMessage {
  return {
    type: "mcp_server.access.changed",
    payload: { subscriptionId: "sub-access", credentials: [], approvals },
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
    expect(model.getSnapshot()).toMatchObject({
      status: { kind: "ready", value: { enabled: true } },
      access: { kind: "ready", value: { credentials: [], approvals: [] } },
      prompt: null,
    });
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

    model.reviewApproval("second");
    expect(prompt()).toBe("second");

    client.access.update(accessChanged([first]));
    expect(prompt()).toBeNull();
    client.access.update(accessChanged([]));
    expect(prompt()).toBeNull();
    stop();
  });

  it("sends auth config patches and approval decisions", async () => {
    const client = new FakeClient();
    const model = createMcpServerModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    await model.configure({
      auth: { oauth: false, bearerTokens: false, defaultPermissions: ["daemon.read"] },
    });
    await model.approve("a1", ["daemon.read", "workspace.read"]);
    await model.deny("a2");
    expect(client.configs).toEqual([
      { auth: { oauth: false, bearerTokens: false, defaultPermissions: ["daemon.read"] } },
    ]);
    expect(client.decisions).toEqual([
      { approvalId: "a1", decision: "approve", permissions: ["daemon.read", "workspace.read"] },
      { approvalId: "a2", decision: "deny" },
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
});
