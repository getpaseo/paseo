import { describe, expect, it } from "vitest";
import {
  PluginProcessMessageSchema,
  PluginProcessRequestSchema,
  parsePluginProcessMessage,
  parsePluginProcessRequest,
} from "./plugin-process-protocol.js";

function expectMessageParity(payload: unknown): void {
  const fast = parsePluginProcessMessage(payload);
  const zod = PluginProcessMessageSchema.safeParse(payload);
  expect(fast.success).toBe(zod.success);
  if (fast.success && zod.success) {
    expect(fast.data).toStrictEqual(zod.data);
  } else if (!fast.success && !zod.success) {
    expect(fast.error.issues).toStrictEqual(zod.error.issues);
    expect(fast.error.message).toBe(zod.error.message);
  }
}

function expectRequestParity(payload: unknown): void {
  const fast = parsePluginProcessRequest(payload);
  const zod = PluginProcessRequestSchema.safeParse(payload);
  expect(fast.success).toBe(zod.success);
  if (fast.success && zod.success) {
    expect(fast.data).toStrictEqual(zod.data);
  } else if (!fast.success && !zod.success) {
    expect(fast.error.issues).toStrictEqual(zod.error.issues);
    expect(fast.error.message).toBe(zod.error.message);
  }
}

const VALID_LAUNCH = {
  command: "/usr/local/bin/claude",
  args: ["--stdio"],
  env: { PATH: "/usr/bin", FOO: "bar" },
};

const VALID_INSTALL_LAUNCH = {
  ...VALID_LAUNCH,
  resolved: true,
};

const VALID_MESSAGES: unknown[] = [
  { type: "settings.changed", settingsId: "main" },
  { type: "settings.changed", settingsId: "" },
  { type: "hooks.changed", hooks: ["agent.open.before", "agent.close.after"] },
  { type: "hooks.changed", hooks: [] },
  { type: "worktree_manager.changed", worktreeManager: null },
  {
    type: "worktree_manager.changed",
    worktreeManager: { hasRemove: true, hasRestore: false },
  },
  {
    type: "tunnel_providers.changed",
    tunnelProviders: [
      { id: "cf", label: "Cloudflare" },
      { id: "ng", label: "ngrok", description: "Fast tunnels", docsUrl: "https://ngrok.com" },
    ],
  },
  {
    type: "ready",
    methods: ["echo"],
    providers: [],
  },
  {
    type: "ready",
    methods: ["echo"],
    subscriptions: ["events"],
    providers: [
      {
        id: "claude",
        label: "Claude",
        description: "Anthropic CLI",
        iconPath: "icon.svg",
        docsUrl: "https://docs.example.com",
        requiresConfiguration: true,
        catalogRefresh: "on_demand",
        hasCatalogCacheKey: true,
        hasStatus: true,
        installation: {
          installUrl: "https://install.example.com",
          updateUrl: "https://update.example.com",
          hasInspect: true,
          hasCheckForUpdates: true,
          hasUpdate: false,
        },
        command: ["claude", "--stdio"],
        launchWrap: true,
      },
    ],
    usageSources: [
      {
        id: "u1",
        label: "Usage",
        provider: "claude",
        providers: ["claude"],
        icon: "gauge",
        refresh: "automatic",
        cacheTtlMs: 300_000,
      },
    ],
    hooks: ["agent.open.before"],
    worktreeManager: { hasRemove: true, hasRestore: true },
    tunnelProviders: [{ id: "cf", label: "Cloudflare" }],
  },
  {
    type: "ready",
    methods: [],
    providers: [],
    subscriptions: undefined,
    usageSources: undefined,
    hooks: undefined,
    worktreeManager: null,
    tunnelProviders: undefined,
  },
  { type: "tunnel.event", exposureId: "exp-1", event: { type: "connecting" } },
  {
    type: "tunnel.event",
    exposureId: "exp-1",
    event: { type: "connecting", detail: "dialing" },
  },
  {
    type: "tunnel.event",
    exposureId: "exp-1",
    event: {
      type: "ready",
      url: "https://a.trycloudflare.com",
      stability: "ephemeral",
      detail: "ok",
    },
  },
  {
    type: "tunnel.event",
    exposureId: "exp-1",
    event: { type: "reconnecting", reason: "eof" },
  },
  {
    type: "tunnel.event",
    exposureId: "exp-1",
    event: { type: "error", message: "timeout", recoverable: true },
  },
  { type: "tunnel.event", exposureId: "exp-1", event: { type: "closed", reason: "done" } },
  { type: "tunnel.closed", exposureId: "exp-1" },
  { type: "tunnel.closed", exposureId: "exp-1", error: "broken pipe" },
  { type: "tunnel.closed", exposureId: "exp-1", error: undefined },
  { type: "result", requestId: "req-1", output: { ok: true } },
  { type: "result", requestId: "req-1", output: undefined },
  { type: "error", requestId: "req-1", error: "boom" },
  {
    type: "provider.installation.report",
    requestId: "req-1",
    report: { type: "stdout", text: "downloading..." },
  },
  {
    type: "provider.installation.report",
    requestId: "req-1",
    report: { type: "stderr", text: "warn" },
  },
  {
    type: "provider.installation.report",
    requestId: "req-1",
    report: { type: "message", text: "done" },
  },
  { type: "fatal", error: "unhandled" },
  { type: "subscription.event", subscriptionId: "sub-1", event: { delta: "abc" } },
  { type: "subscription.event", subscriptionId: "sub-1", event: undefined },
  { type: "subscription.closed", subscriptionId: "sub-1" },
  { type: "subscription.closed", subscriptionId: "sub-1", error: "closed" },
  {
    type: "provider.connected",
    connectionId: "conn-1",
    version: 1,
    capabilities: ["prompt.message", "session.persistence"],
  },
  { type: "provider.connect_failed", connectionId: "conn-1", error: "ENOENT" },
  { type: "provider.accepted", connectionId: "conn-1", acceptanceId: "acc-1" },
  {
    type: "provider.rejected",
    connectionId: "conn-1",
    acceptanceId: "acc-1",
    error: "rejected",
  },
  {
    type: "provider.event",
    connectionId: "conn-1",
    event: { type: "request.completed", requestId: "req-1" },
  },
  {
    type: "provider.event",
    connectionId: "conn-1",
    event: {
      type: "timeline.item",
      sessionId: "sess-1",
      item: { id: "item-1", type: "assistant_message", text: "hello" },
      timestamp: "2026-12-13T00:00:00Z",
    },
  },
  {
    type: "provider.event",
    connectionId: "conn-1",
    event: {
      type: "session.turn",
      sessionId: "sess-1",
      turnId: "turn-1",
      state: "completed",
      metrics: [{ label: "Latency", value: "120ms", tone: "ok" }],
    },
  },
  { type: "provider.closed", connectionId: "conn-1" },
  { type: "provider.closed", connectionId: "conn-1", error: "eof" },
  { type: "notification.send", requestId: "req-1", input: { title: "Hi" } },
  { type: "paseo_frame", data: '{"type":"ping"}', isBinary: false },
  { type: "paseo_frame", data: new Uint8Array([1, 2, 3, 4]), isBinary: true },
  { type: "paseo_close" },
];

const VALID_REQUESTS: unknown[] = [
  {
    type: "tool.call",
    requestId: "req-1",
    agent: {
      id: "agent-1",
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "claude",
      cwd: "/repo",
      title: "Fix bug",
      background: false,
      metadata: { source: "ui", nested: [1, 2] },
    },
    name: "read_file",
    input: { path: "README.md" },
  },
  { type: "tool.cancel", requestId: "req-1" },
  { type: "tools.detach", agentId: "agent-1" },
  { type: "provider.status", requestId: "req-1", providerId: "claude", request: {} },
  {
    type: "provider.status",
    requestId: "req-1",
    providerId: "claude",
    request: { launch: VALID_LAUNCH },
  },
  {
    type: "provider.installation.inspect",
    requestId: "req-1",
    providerId: "claude",
    request: { launch: VALID_INSTALL_LAUNCH },
  },
  {
    type: "provider.installation.update",
    requestId: "req-1",
    providerId: "claude",
    request: {},
  },
  {
    type: "provider.installation.check_updates",
    requestId: "req-1",
    providerId: "claude",
    request: { launch: VALID_INSTALL_LAUNCH, installedVersion: "1.2.3" },
  },
  { type: "provider.installation.cancel", requestId: "req-1" },
  {
    type: "initialize",
    pluginId: "my-plugin",
    bundle: "module.exports = {}",
    appVersion: "1.0.0",
    pluginDirectory: "/plugins/my-plugin",
    dataDir: "/data",
    host: { id: "host-1", label: "mac-mini" },
  },
  {
    type: "initialize",
    pluginId: "my-plugin",
    bundle: "module.exports = {}",
    appVersion: "1.0.0",
    pluginDirectory: "/plugins/my-plugin",
    dataDir: "/data",
    host: { id: "host-1", label: "mac-mini" },
    settingsDirectory: "/settings/my-plugin",
  },
  {
    type: "provider.catalog_key",
    requestId: "req-1",
    providerId: "claude",
    options: { scope: "global", force: true, launch: VALID_LAUNCH },
  },
  {
    type: "provider.catalog_key",
    requestId: "req-1",
    providerId: "claude",
    options: { scope: "workspace", cwd: "/repo" },
  },
  { type: "hook", requestId: "req-1", name: "agent.open.before", input: { a: 1 } },
  { type: "hook.cancel", requestId: "req-1" },
  { type: "worktree.create", requestId: "req-1", request: { branch: "feat" } },
  { type: "worktree.remove", requestId: "req-1", request: { path: "/wt" } },
  { type: "worktree.restore", requestId: "req-1", request: { path: "/wt" } },
  { type: "worktree.cancel", requestId: "req-1" },
  { type: "tunnel.status", requestId: "req-1", providerId: "cf" },
  { type: "tunnel.status.cancel", requestId: "req-1" },
  {
    type: "tunnel.open",
    exposureId: "exp-1",
    providerId: "cf",
    target: { id: "t1", host: "127.0.0.1", port: 3000, label: "Web", slug: "web" },
  },
  { type: "tunnel.close", exposureId: "exp-1" },
  { type: "usage.fetch", requestId: "req-1", sourceId: "src-1", input: null },
  {
    type: "usage.discover",
    requestId: "req-1",
    sourceId: "src-1",
    scope: { kind: "global", launch: VALID_LAUNCH },
  },
  {
    type: "usage.discover",
    requestId: "req-1",
    sourceId: "src-1",
    scope: {
      kind: "session",
      provider: "claude",
      model: "sonnet",
      env: { HOME: "/home/u" },
      offline: true,
    },
  },
  { type: "invoke", requestId: "req-1", method: "ping", input: undefined },
  {
    type: "subscribe",
    requestId: "req-1",
    subscriptionId: "sub-1",
    method: "watch",
    input: { filter: "*" },
  },
  { type: "unsubscribe", subscriptionId: "sub-1" },
  {
    type: "provider.connect",
    providerId: "claude",
    connectionId: "conn-1",
    request: {
      launch: VALID_LAUNCH,
      clientInfo: { name: "paseo", title: "Paseo", version: "1.0.0" },
      versions: [1],
      capabilities: ["prompt.message"],
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-1",
    input: { type: "catalog", requestId: "req-1", cwd: "/repo" },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-2",
    input: { type: "sessions", requestId: "req-2", query: "bug", limit: 20 },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-3",
    input: {
      type: "session.open",
      requestId: "req-3",
      sessionId: "sess-1",
      config: {
        cwd: "/repo",
        env: { PATH: "/usr/bin" },
        mcpServers: {
          local: { type: "stdio", command: "mcp", args: ["--port", "1"], alwaysLoad: true },
          remote: { type: "http", url: "https://mcp.example.com", headers: { Auth: "Bearer x" } },
        },
        toolPolicy: { preapproved: [{ kind: "mcp", server: "local", tool: "read" }] },
        model: "sonnet",
        settings: { temperature: 0.2 },
        providerOptions: { reasoning: "high" },
        persist: true,
        wrap: ["env", "FOO=1"],
      },
      persistence: { version: 1, data: { cursor: "abc" } },
      history: "replay",
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-4",
    input: {
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "msg-1",
        delivery: "auto",
        input: {
          type: "message",
          content: [
            { type: "text", text: "Hello world" },
            { type: "image", data: "base64==", mimeType: "image/png" },
            {
              type: "uploaded_file",
              id: "f1",
              fileName: "a.txt",
              mimeType: "text/plain",
              size: 10,
              path: "/tmp/a.txt",
            },
          ],
        },
        clearPendingPermissions: false,
      },
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-5",
    input: {
      type: "session.prompt",
      sessionId: "sess-1",
      prompt: {
        clientMessageId: "msg-2",
        delivery: "steer",
        input: { type: "command", name: "compact", arguments: "" },
      },
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-6",
    input: { type: "session.interrupt", requestId: "req-6", sessionId: "sess-1" },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-7",
    input: {
      type: "session.permission",
      sessionId: "sess-1",
      permissionId: "perm-1",
      response: {
        behavior: "allow",
        selectedActionId: "allow_once",
        updatedInput: { cmd: "ls" },
        updatedPermissions: [{ tool: "shell" }],
      },
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-8",
    input: {
      type: "session.permission",
      sessionId: "sess-1",
      permissionId: "perm-2",
      response: { behavior: "deny", message: "nope", interrupt: true },
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-9",
    input: {
      type: "session.configure",
      requestId: "req-9",
      sessionId: "sess-1",
      changes: { model: "opus", mode: null, providerOptions: { k: "v" } },
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-10",
    input: {
      type: "session.revert",
      requestId: "req-10",
      sessionId: "sess-1",
      token: { turn: 3 },
      scope: "both",
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-11",
    input: {
      type: "session.archive",
      requestId: "req-11",
      persistence: { version: 0, data: null },
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-12",
    input: {
      type: "session.unarchive",
      requestId: "req-12",
      persistence: { version: 0, data: "id" },
    },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-13",
    input: { type: "session.can_stop_runtime", requestId: "req-13", sessionId: "sess-1" },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-14",
    input: { type: "session.close", requestId: "req-14", sessionId: "sess-1" },
  },
  {
    type: "provider.send",
    connectionId: "conn-1",
    acceptanceId: "acc-15",
    input: { type: "request.cancel", requestId: "req-15" },
  },
  { type: "provider.close", connectionId: "conn-1" },
  {
    type: "notification.result",
    requestId: "req-1",
    result: { status: "sent", notificationId: "n-1" },
  },
  {
    type: "notification.result",
    requestId: "req-2",
    result: { status: "suppressed", reason: "focused" },
  },
  { type: "notification.result", requestId: "req-3", result: { status: "deduplicated" } },
  { type: "notification.result", requestId: "req-4", result: { status: "rate_limited" } },
  { type: "notification.error", requestId: "req-1", error: "denied" },
  { type: "shutdown" },
  { type: "paseo_frame", data: '{"hello":1}', isBinary: false },
  { type: "paseo_frame", data: new Uint8Array([9, 8, 7]), isBinary: true },
  { type: "paseo_close" },
];

describe("plugin-process-protocol fast parsers parity", () => {
  it("matches PluginProcessMessageSchema.safeParse for all valid message variants", () => {
    for (const message of VALID_MESSAGES) {
      expectMessageParity(message);
    }
  });

  it("matches PluginProcessRequestSchema.safeParse for all valid request variants", () => {
    for (const request of VALID_REQUESTS) {
      expectRequestParity(request);
    }
  });

  it("rejects an initialize request without a valid data directory and host identically to Zod", () => {
    const request = {
      type: "initialize",
      pluginId: "my-plugin",
      bundle: "module.exports = {}",
      appVersion: "1.0.0",
      pluginDirectory: "/plugins/my-plugin",
      dataDir: "/data",
      host: { id: "host-1", label: "mac-mini" },
    };
    const { dataDir: _dataDir, ...withoutDataDir } = request;
    const { host: _host, ...withoutHost } = request;
    expectRequestParity(withoutDataDir);
    expectRequestParity(withoutHost);
    expectRequestParity({ ...request, dataDir: "" });
    expectRequestParity({ ...request, host: { id: "", label: "mac-mini" } });
    expectRequestParity({ ...request, host: { ...request.host, extra: true } });
  });

  it("rejects extra unknown keys on .strict() message objects identically to Zod", () => {
    const cases: unknown[] = [
      { type: "paseo_close", extra: true },
      { type: "paseo_frame", data: "hi", isBinary: false, extra: undefined },
      { type: "fatal", error: "boom", unexpected: 1 },
      { type: "result", requestId: "r1", output: 1, extra: "no" },
      { type: "subscription.event", subscriptionId: "s1", event: 1, extra: "no" },
      {
        type: "worktree_manager.changed",
        worktreeManager: { hasRemove: true, hasRestore: false, extra: 1 },
      },
      {
        type: "tunnel_providers.changed",
        tunnelProviders: [{ id: "cf", label: "CF", extra: 1 }],
      },
      {
        type: "ready",
        methods: [],
        providers: [{ id: "p", label: "P", extra: 1 }],
      },
      {
        type: "ready",
        methods: [],
        providers: [],
        usageSources: [{ id: "u", label: "U", extra: 1 }],
      },
      {
        type: "provider.event",
        connectionId: "c1",
        event: { type: "request.completed", requestId: "r1" },
        extra: 1,
      },
    ];
    for (const payload of cases) {
      expectMessageParity(payload);
    }
  });

  it("rejects extra unknown keys on .strict() request objects identically to Zod", () => {
    const cases: unknown[] = [
      { type: "shutdown", unexpected: true },
      { type: "paseo_frame", data: "hi", isBinary: false, extra: undefined },
      { type: "invoke", requestId: "r1", method: "m", input: null, extra: 1 },
      {
        type: "provider.status",
        requestId: "r1",
        providerId: "p1",
        request: { extra: 1 },
      },
      {
        type: "provider.installation.inspect",
        requestId: "r1",
        providerId: "p1",
        request: { launch: { ...VALID_INSTALL_LAUNCH, extra: 1 } },
      },
      {
        type: "provider.catalog_key",
        requestId: "r1",
        providerId: "p1",
        options: { scope: "global", extra: 1 },
      },
      {
        type: "provider.connect",
        providerId: "p1",
        connectionId: "c1",
        request: { versions: [1], capabilities: [], extra: 1 },
      },
      {
        type: "notification.result",
        requestId: "r1",
        result: { status: "deduplicated", extra: 1 },
      },
      {
        type: "tool.call",
        requestId: "r1",
        agent: {
          id: "a1",
          workspaceId: null,
          parentAgentId: null,
          provider: "claude",
          cwd: "/",
          title: null,
          background: false,
          metadata: {},
          extra: 1,
        },
        name: "t",
        input: {},
      },
    ];
    for (const payload of cases) {
      expectRequestParity(payload);
    }
  });

  it("strips unknown keys on .strip() nested schemas identically to Zod", () => {
    const messagesWithStrip: unknown[] = [
      {
        type: "tunnel.event",
        exposureId: "exp-1",
        event: { type: "ready", url: "https://a.b", extraField: "strip-me" },
      },
      {
        type: "provider.installation.report",
        requestId: "req-1",
        report: { type: "stdout", text: "ok", extraField: 123 },
      },
      {
        type: "provider.event",
        connectionId: "conn-1",
        event: { type: "request.completed", requestId: "req-1", extraField: "strip-me" },
      },
    ];
    for (const message of messagesWithStrip) {
      expectMessageParity(message);
    }

    const requestsWithStrip: unknown[] = [
      {
        type: "tunnel.open",
        exposureId: "exp-1",
        providerId: "cf",
        target: { id: "t1", host: "127.0.0.1", port: 8080, extraField: "strip-me" },
      },
      {
        type: "provider.status",
        requestId: "req-1",
        providerId: "claude",
        request: { launch: { ...VALID_LAUNCH, extraField: "strip-me" } },
      },
      {
        type: "usage.discover",
        requestId: "req-1",
        sourceId: "src-1",
        scope: { kind: "global", extraField: "strip-me" },
      },
      {
        type: "provider.send",
        connectionId: "conn-1",
        acceptanceId: "acc-1",
        input: {
          type: "session.prompt",
          sessionId: "sess-1",
          extraInputKey: "strip-me",
          prompt: {
            clientMessageId: "m1",
            delivery: "auto",
            input: {
              type: "message",
              content: [{ type: "text", mimeType: "text/plain", text: "attached" }],
            },
          },
        },
      },
    ];
    for (const request of requestsWithStrip) {
      expectRequestParity(request);
    }
  });

  it("matches Zod on invalid payloads, missing unknown keys, and edge cases", () => {
    const nullProtoMessage = Object.assign(Object.create(null), {
      type: "fatal",
      error: "from-null-proto",
    });
    expectMessageParity(nullProtoMessage);

    const nullProtoRequest = Object.assign(Object.create(null), {
      type: "shutdown",
    });
    expectRequestParity(nullProtoRequest);

    const invalidMessages: unknown[] = [
      null,
      undefined,
      42,
      "paseo_close",
      [],
      {},
      { type: "unknown.variant" },
      { type: "paseo_frame", data: 123, isBinary: false },
      { type: "paseo_frame", data: "hi", isBinary: "no" },
      { type: "result", requestId: "req-1" }, // missing required z.unknown() key
      { type: "result", requestId: "", output: 1 },
      { type: "subscription.event", subscriptionId: "sub-1" },
      { type: "notification.send", requestId: "req-1" },
      { type: "provider.connected", connectionId: "c1", version: 0, capabilities: [] },
      { type: "provider.connected", connectionId: "c1", version: 1.5, capabilities: [] },
      { type: "provider.event", connectionId: "c1", event: { type: "invalid" } },
      { type: "tunnel.event", exposureId: "e1", event: { type: "ready", url: "" } },
      { type: "tunnel.closed", exposureId: "e1", error: 123 },
      {
        type: "ready",
        methods: ["a"],
        providers: [],
        usageSources: [{ id: "u1", label: "U", cacheTtlMs: -1 }],
      },
    ];
    for (const payload of invalidMessages) {
      expectMessageParity(payload);
    }

    const invalidRequests: unknown[] = [
      null,
      undefined,
      "shutdown",
      [],
      {},
      { type: "unknown.variant" },
      { type: "invoke", requestId: "r1", method: "m" }, // missing required z.unknown() key
      { type: "hook", requestId: "r1", name: "h" },
      { type: "worktree.create", requestId: "r1" },
      { type: "usage.fetch", requestId: "r1", sourceId: "s1" },
      {
        type: "tunnel.open",
        exposureId: "e1",
        providerId: "cf",
        target: { id: "t1", host: "127.0.0.1", port: 70000 },
      },
      {
        type: "tunnel.open",
        exposureId: "e1",
        providerId: "cf",
        target: { id: "t1", host: "127.0.0.1", port: 0 },
      },
      {
        type: "provider.send",
        connectionId: "c1",
        acceptanceId: "a1",
        input: { type: "request.cancel", requestId: "" },
      },
      {
        type: "provider.send",
        connectionId: "c1",
        acceptanceId: "a1",
        input: {
          type: "session.revert",
          requestId: "r1",
          sessionId: "s1",
          token: Number.NaN,
          scope: "both",
        },
      },
      {
        type: "notification.result",
        requestId: "r1",
        result: { status: "suppressed", reason: "other" },
      },
    ];
    for (const payload of invalidRequests) {
      expectRequestParity(payload);
    }
  });
});
