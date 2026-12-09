import { describe, expect, it } from "vitest";
import type {
  ExternalMcpAccess,
  ExternalMcpApproval,
  ExternalMcpStatus,
  SessionOutboundMessage,
} from "@getpaseo/protocol/messages";
import {
  createExternalMcpModel,
  type ExternalMcpClient,
  type ExternalMcpObservation,
} from "./model";
import { fakeApproval, fakeStatus } from "./test-fixtures";

type Observer<Snapshot> = Parameters<ExternalMcpObservation<Snapshot>["subscribe"]>[0];

/** A daemon subscription the test drives by hand. */
class FakeObservation<Snapshot> implements ExternalMcpObservation<Snapshot> {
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

class FakeClient implements ExternalMcpClient {
  status = new FakeObservation<{ status: ExternalMcpStatus }>();
  access = new FakeObservation<ExternalMcpAccess>();
  decisions: unknown[] = [];
  constructor(private readonly features: { externalMcp?: boolean } = { externalMcp: true }) {}
  getLastServerInfoMessage() {
    return { features: this.features };
  }
  observeExternalMcpStatus() {
    return this.status;
  }
  observeExternalMcpAccess() {
    return this.access;
  }
  async configureExternalMcp(patch: { enabled?: boolean }) {
    return fakeStatus({ enabled: patch.enabled ?? false });
  }
  async listTunnelProviders() {
    return { providers: [] };
  }
  async createExternalMcpToken(): Promise<never> {
    throw new Error("not used");
  }
  async revokeExternalMcpCredential() {
    return true;
  }
  async decideExternalMcpApproval(input: unknown) {
    this.decisions.push(input);
  }
  async createExternalMcpApprovalCode(): Promise<never> {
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

function accessChanged(approvals: ExternalMcpApproval[]): SessionOutboundMessage {
  return {
    type: "external_mcp.access.changed",
    payload: { subscriptionId: "sub-access", credentials: [], approvals },
  };
}

describe("External MCP model", () => {
  it("reports an offline host and a host too old for External MCP", () => {
    const host = fakeHost(null);
    const model = createExternalMcpModel(host);
    const stop = model.subscribe(() => {});
    expect(model.getSnapshot()).toEqual({ host: "offline" });

    host.connect(new FakeClient({}));
    expect(model.getSnapshot()).toEqual({ host: "unsupported" });
    stop();
  });

  it("follows status and access from snapshot through changes", () => {
    const client = new FakeClient();
    const model = createExternalMcpModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    expect(model.getSnapshot()).toMatchObject({
      host: "online",
      status: { kind: "loading" },
      access: { kind: "loading" },
    });

    client.status.snapshot({ status: fakeStatus({ enabled: false }) });
    client.access.snapshot({ credentials: [], approvals: [] });
    client.status.update({
      type: "external_mcp.status.changed",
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
    const model = createExternalMcpModel(fakeHost(client));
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
    const model = createExternalMcpModel(fakeHost(client));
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
    const model = createExternalMcpModel(fakeHost(client));
    const stop = model.subscribe(() => {});
    await model.approve("a1", ["daemon.read", "workspace.read"]);
    await model.deny("a2");
    expect(client.decisions).toEqual([
      { approvalId: "a1", decision: "approve", permissions: ["daemon.read", "workspace.read"] },
      { approvalId: "a2", decision: "deny" },
    ]);
    stop();
  });

  it("drops the old host's subscriptions on reconnect and after the last listener leaves", () => {
    const before = new FakeClient();
    const host = fakeHost(before);
    const model = createExternalMcpModel(host);
    const stop = model.subscribe(() => {});
    const after = new FakeClient();
    host.connect(after);
    expect(before.status.released).toBe(true);
    expect(before.access.released).toBe(true);

    // A late message from the old connection changes nothing.
    before.status.snapshot({ status: fakeStatus({ enabled: true }) });
    expect(model.getSnapshot()).toMatchObject({ status: { kind: "loading" } });

    stop();
    expect(after.status.released).toBe(true);
    expect(after.access.released).toBe(true);
  });

  it("refuses commands while the host is offline", async () => {
    const model = createExternalMcpModel(fakeHost(null));
    const stop = model.subscribe(() => {});
    await expect(model.configure({ enabled: true })).rejects.toThrow("The host is not connected.");
    stop();
  });
});
