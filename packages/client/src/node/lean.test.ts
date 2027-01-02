import { ed25519 } from "@noble/curves/ed25519.js";
import { buildHostAuthTranscript } from "@getpaseo/protocol/device-auth-transcript";
import { describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { KNOWN_HELLO_REJECTED_REASONS } from "@getpaseo/protocol/messages";
import {
  exportPublicKey,
  generateKeyPair,
  openDaemonSecureChannel,
  type Transport,
} from "@getpaseo/relay/e2ee";
import { leanProtocolCodec } from "../daemon-protocol-codec-lean.js";
import { strictProtocolCodec } from "../daemon-protocol-codec-strict.js";
import { generateDeviceKeypair } from "../device-auth.js";
import { createLeanHostClient } from "./lean.js";

function handleDirectServerConnection(ws: WebSocket, beforeHosts: unknown[] = []): void {
  ws.on("message", (raw) => {
    const parsed = JSON.parse(raw.toString("utf8")) as {
      type: string;
      message?: { type: string; requestId?: string };
    };
    if (parsed.type === "hello") {
      ws.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: "srv_lean_test",
              hostname: "lean-host",
              version: "0.18.1",
              features: {
                ownedSubscriptions: true,
                connectedHosts: true,
                providerOptionControls: true,
              },
            },
          },
        }),
      );
      return;
    }
    if (parsed.type === "session" && parsed.message?.type === "hosts.list.request") {
      for (const message of beforeHosts) ws.send(JSON.stringify({ type: "session", message }));
      ws.send(
        JSON.stringify({
          type: "session",
          message: {
            type: "hosts.list.response",
            payload: {
              requestId: parsed.message.requestId,
              directory: { hosts: [] },
            },
          },
        }),
      );
    }
  });
}

function createRelayWireTransport(ws: WebSocket): Transport {
  const transport: Transport = {
    send: (data) => {
      ws.send(data instanceof ArrayBuffer ? Buffer.from(data) : data);
    },
    close: (code, reason) => ws.close(code, reason),
    onmessage: null,
    onclose: null,
    onerror: null,
  };
  ws.on("message", (data, isBinary) => {
    if (!isBinary) {
      transport.onmessage?.({ data: data.toString("utf8"), isBinary: false });
      return;
    }
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
    transport.onmessage?.({
      data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
      isBinary: true,
    });
  });
  ws.on("close", (code, reason) => transport.onclose?.(code, reason.toString("utf8")));
  ws.on("error", (err) => transport.onerror?.(err));
  return transport;
}

const RELAY_SERVER_INFO = {
  type: "session",
  message: {
    type: "status",
    payload: {
      status: "server_info",
      serverId: "srv_relay_lean",
      hostname: "relay-host",
      version: "0.18.1",
      features: { relayProtectedSecurity: true },
    },
  },
};

interface HostHello {
  device: { publicKeyB64: string };
  hostAuth: { nonce: string };
}

async function handleRelayServerConnection(
  ws: WebSocket,
  daemonKeys: ReturnType<typeof generateKeyPair>,
  answerHello: (hello: HostHello) => unknown = () => RELAY_SERVER_INFO,
): Promise<void> {
  const transport = createRelayWireTransport(ws);
  let secureChannel: Awaited<ReturnType<typeof openDaemonSecureChannel>> | null = null;
  secureChannel = await openDaemonSecureChannel(transport, {
    daemonKeyPair: daemonKeys,
    events: {
      onopen: () => {},
      onmessage: (data) => {
        const text = typeof data === "string" ? data : Buffer.from(data).toString("utf8");
        const parsed = JSON.parse(text) as { type: string } & HostHello;
        if (parsed.type === "hello") {
          void secureChannel?.send(JSON.stringify(answerHello(parsed)));
        }
        if (parsed.type === "hello.proof") {
          void secureChannel?.send(JSON.stringify(RELAY_SERVER_INFO));
        }
      },
      onclose: () => {},
      onerror: () => {},
    },
  });
}

function signedRelayChallenge(
  hello: HostHello,
  listener: ReturnType<typeof generateDeviceKeypair>,
  x25519KeyB64: string,
) {
  const nonce = "bm9uY2U=";
  const transcript = buildHostAuthTranscript({
    role: "listener",
    serverId: "srv_relay_lean",
    listenerX25519KeyB64: x25519KeyB64,
    listenerSigningKeyB64: listener.publicKeyB64,
    dialerSigningKeyB64: hello.device.publicKeyB64,
    dialerNonce: hello.hostAuth.nonce,
    listenerNonce: nonce,
  });
  const signature = ed25519.sign(transcript, listener.privateKeyBytes);
  return {
    type: "hello.challenge",
    nonce,
    daemonPublicKeyB64: x25519KeyB64,
    serverId: "srv_relay_lean",
    hostAuth: {
      alg: "ed25519",
      publicKeyB64: listener.publicKeyB64,
      signatureB64: Buffer.from(signature).toString("base64"),
    },
  };
}

describe("leanProtocolCodec", () => {
  it("matches strict parseServerInfo normalization for valid and invalid payloads", () => {
    const validCases: unknown[] = [
      {
        status: "server_info",
        serverId: "  srv_123  ",
        hostname: "  dev-box  ",
        version: " 0.18.1 ",
        protocolVersion: 2,
        desktopManaged: false,
        features: { ownedSubscriptions: true, relayProtectedSecurity: true },
        capabilities: {
          voice: {
            dictation: { enabled: true, reason: "ok" },
            voice: { enabled: false, reason: "disabled" },
          },
          extraCapability: true,
        },
        extraField: "kept",
      },
      {
        status: "server_info",
        serverId: "srv_minimal",
        hostname: "   ",
        version: null,
        capabilities: { voice: { dictation: "bad" } },
      },
    ];
    for (const payload of validCases) {
      expect(leanProtocolCodec.parseServerInfo(payload)).toEqual(
        strictProtocolCodec.parseServerInfo(payload),
      );
    }

    const invalidCases: unknown[] = [
      null,
      { status: "other", serverId: "srv_1" },
      { status: "server_info", serverId: "   " },
      { status: "server_info", serverId: "srv_1", protocolVersion: 1.5 },
    ];
    for (const payload of invalidCases) {
      expect(leanProtocolCodec.parseServerInfo(payload)).toBeNull();
      expect(strictProtocolCodec.parseServerInfo(payload)).toBeNull();
    }
  });

  it("delivers future refusal actions and authentication variants like strictProtocolCodec", () => {
    const frames = [
      {
        type: "hello.rejected",
        reason: "auth_required",
        action: { type: "future_action", foo: 1 },
      },
      {
        type: "session",
        message: {
          type: "authentication.attempt.update",
          payload: {
            subscriptionId: "subscription-1",
            attempt: {
              id: "attempt-1",
              sourceId: "source-1",
              methodId: "browser",
              state: "awaiting_approval",
              deadline: "2099-01-01T00:00:00.000Z",
              step: { message: "Approve", actions: [{ type: "future_action" }] },
            },
          },
        },
      },
    ];
    for (const frame of frames) {
      for (const codec of [leanProtocolCodec, strictProtocolCodec]) {
        expect(codec.validateOutbound(frame)).toMatchObject({ success: true, data: frame });
      }
    }
  });

  it("validates outbound WS envelopes and matches strictProtocolCodec on open hello.rejected frames", () => {
    expect(leanProtocolCodec.validateOutbound({ type: "pong" }).success).toBe(true);
    const validHelloRejectedFrames: unknown[] = [
      ...KNOWN_HELLO_REJECTED_REASONS.map((reason) => ({
        type: "hello.rejected",
        reason,
        accepts: reason === "incompatible_protocol" ? [] : ["password"],
      })),
      {
        type: "hello.rejected",
        reason: "pairing_required",
        accepts: ["invite"],
        message: "Pair again.",
      },
      { type: "hello.rejected", reason: "maintenance", accepts: [] },
      { type: "hello.rejected", reason: "rate_limited" },
    ];
    for (const frame of validHelloRejectedFrames) {
      expect(leanProtocolCodec.validateOutbound(frame).success).toBe(true);
      expect(strictProtocolCodec.validateOutbound(frame).success).toBe(true);
    }

    const invalidHelloRejectedFrames: unknown[] = [
      { type: "hello.rejected" },
      { type: "hello.rejected", reason: "" },
      { type: "hello.rejected", reason: 42 },
      { type: "hello.rejected", reason: "pairing_required", accepts: "invite" },
      { type: "hello.rejected", reason: "pairing_required", accepts: [""] },
      { type: "hello.rejected", reason: "pairing_required", message: 123 },
    ];
    for (const frame of invalidHelloRejectedFrames) {
      expect(leanProtocolCodec.validateOutbound(frame).success).toBe(false);
      expect(strictProtocolCodec.validateOutbound(frame).success).toBe(false);
    }

    expect(
      leanProtocolCodec.validateOutbound({
        type: "session",
        message: { type: "status", payload: { status: "server_info", serverId: "srv_1" } },
      }).success,
    ).toBe(true);
    expect(leanProtocolCodec.validateOutbound({ type: "session", message: {} }).success).toBe(
      false,
    );
    expect(leanProtocolCodec.validateOutbound({ type: "unknown" }).success).toBe(false);
  });

  it("matches strictProtocolCodec on the host proof in hello.challenge", () => {
    const hostAuth = { alg: "ed25519", publicKeyB64: "a2V5", signatureB64: "c2ln" };
    const frames: [unknown, boolean][] = [
      [undefined, true],
      [hostAuth, true],
      [null, false],
      [{ ...hostAuth, alg: "rsa" }, false],
      [{ ...hostAuth, publicKeyB64: 1 }, false],
      [{ ...hostAuth, signatureB64: undefined }, false],
    ];
    for (const [value, valid] of frames) {
      const frame = {
        type: "hello.challenge",
        nonce: "n",
        daemonPublicKeyB64: "k",
        hostAuth: value,
      };
      expect(leanProtocolCodec.validateOutbound(frame).success).toBe(valid);
      expect(strictProtocolCodec.validateOutbound(frame).success).toBe(valid);
    }
  });

  it("rejects session messages whose payload is missing or not a record, without rejecting payload-less valid types", () => {
    const missingOrMalformedPayloadFrames: unknown[] = [
      { type: "session", message: { type: "agent_update" } },
      { type: "session", message: { type: "agent_update", payload: null } },
      { type: "session", message: { type: "agent_update", payload: "upsert" } },
      { type: "session", message: { type: "agent_update", payload: [] } },
      { type: "session", message: { type: "agent_update", payload: 42 } },
    ];
    for (const frame of missingOrMalformedPayloadFrames) {
      expect(leanProtocolCodec.validateOutbound(frame)).toEqual({
        success: false,
        error: { message: "Invalid session outbound message payload" },
      });
    }

    // Payload is prefault-seeded by protocol defaults, so a payload-less frame stays valid.
    expect(
      leanProtocolCodec.validateOutbound({
        type: "session",
        message: { type: "pull_request_timeline_response" },
      }).success,
    ).toBe(true);

    // The one session outbound type whose schema has no payload field at all.
    const request = {
      type: "session",
      message: {
        type: "browser.automation.execute.request",
        requestId: "req_1",
        command: {
          command: "snapshot",
          args: { browserId: "11111111-1111-4111-8111-111111111111" },
        },
      },
    };
    expect(strictProtocolCodec.validateOutbound(request).success).toBe(true);
    expect(leanProtocolCodec.validateOutbound(request).success).toBe(true);
  });

  it("applies protocol schema defaults matching strictProtocolCodec on outbound responses", () => {
    const legacyOutboundFrames: unknown[] = [
      {
        type: "session",
        message: {
          type: "get_providers_snapshot_response",
          payload: {
            requestId: "req_1",
            generatedAt: "2026-01-01T00:00:00.000Z",
            entries: [
              {
                provider: "claude",
                status: "ready",
                models: [],
                modes: [],
              },
            ],
          },
        },
      },
      {
        type: "session",
        message: {
          type: "project.remove.response",
          payload: {
            requestId: "req_2",
            projectId: "proj_1",
            accepted: true,
            error: null,
          },
        },
      },
      {
        type: "session",
        message: {
          type: "fetch_workspaces_response",
          payload: {
            requestId: "req_3",
            entries: [
              {
                id: "ws_1",
                projectId: "proj_1",
                projectDisplayName: "repo",
                projectRootPath: "/repo",
                projectKind: "git",
                workspaceKind: "checkout",
                name: "main",
                status: "done",
                activityAt: "2026-01-01T00:00:00.000Z",
                gitRuntime: {
                  currentBranch: "main",
                  isDirty: false,
                },
                githubRuntime: {
                  pullRequest: null,
                },
                project: {
                  projectKey: "repo",
                  projectName: "repo",
                  checkout: {
                    cwd: "/repo",
                    isGit: true,
                    currentBranch: "main",
                    remoteUrl: null,
                    isPaseoOwnedWorktree: false,
                  },
                },
              },
              {
                id: "ws_2",
                projectId: "proj_2",
                projectDisplayName: "repo-scripts",
                projectRootPath: "/repo-scripts",
                projectKind: "non_git",
                workspaceKind: "directory",
                name: "repo-scripts",
                status: "done",
                activityAt: "2026-01-01T00:00:00.000Z",
                scripts: [
                  {
                    scriptName: "dev",
                    hostname: "localhost",
                    port: 3000,
                    lifecycle: "stopped",
                    health: null,
                  },
                ],
                gitRuntime: {
                  currentBranch: null,
                  isDirty: false,
                },
                githubRuntime: {
                  pullRequest: null,
                },
                project: {
                  projectKey: "repo-scripts",
                  projectName: "repo-scripts",
                  checkout: {
                    cwd: "/repo-scripts",
                    isGit: false,
                    currentBranch: null,
                    remoteUrl: null,
                    isPaseoOwnedWorktree: false,
                    mainRepoRoot: null,
                  },
                },
              },
            ],
            pageInfo: {
              nextCursor: null,
              prevCursor: null,
              hasMore: false,
            },
          },
        },
      },
      {
        type: "session",
        message: {
          type: "fetch_agents_response",
          payload: {
            requestId: "req_4",
            entries: [
              {
                agent: {
                  id: "agent_1",
                  provider: "claude",
                  cwd: "/repo",
                  model: "claude-sonnet",
                  status: "idle",
                  createdAt: "2026-01-01T00:00:00.000Z",
                  updatedAt: "2026-01-01T00:00:00.000Z",
                  lastUserMessageAt: null,
                  capabilities: {
                    supportsStreaming: true,
                    supportsSessionPersistence: true,
                    supportsDynamicModes: true,
                    supportsMcpServers: false,
                    supportsReasoningStream: false,
                    supportsToolInvocations: true,
                  },
                  currentModeId: null,
                  availableModes: [],
                  pendingPermissions: [
                    {
                      id: "perm_1",
                      provider: "claude",
                      name: "setup",
                      kind: "tool",
                      detail: {
                        type: "worktree_setup",
                        branchName: "feat/test",
                        worktreePath: "/repo-wt",
                        log: "",
                        commands: [
                          {
                            index: 1,
                            command: "npm ci",
                            cwd: "/repo-wt",
                            status: "running",
                            exitCode: null,
                          },
                        ],
                      },
                    },
                  ],
                  persistence: null,
                  title: null,
                  requiresAttention: false,
                  attentionReason: null,
                  attentionTimestamp: null,
                  archivedAt: null,
                },
                project: {
                  projectKey: "repo",
                  projectName: "repo",
                  checkout: {
                    cwd: "/repo",
                    isGit: true,
                    currentBranch: "main",
                    remoteUrl: null,
                    isPaseoOwnedWorktree: false,
                  },
                },
              },
            ],
            pageInfo: {
              nextCursor: null,
              prevCursor: null,
              hasMore: false,
            },
          },
        },
      },
      {
        type: "session",
        message: {
          type: "checkout_pr_status_response",
          payload: {
            requestId: "req_5",
            cwd: "/repo",
            githubFeaturesEnabled: true,
            status: {
              number: 42,
              url: "https://github.com/getpaseo/paseo/pull/42",
              title: "Test PR",
              state: "OPEN",
              isMerged: false,
              baseRefName: "main",
              headRefName: "feat/test",
              github: {},
            },
            error: null,
          },
        },
      },
      {
        type: "session",
        message: {
          type: "pull_request_timeline_response",
        },
      },
    ];

    for (const frame of legacyOutboundFrames) {
      const lean = leanProtocolCodec.validateOutbound(structuredClone(frame));
      const strict = strictProtocolCodec.validateOutbound(structuredClone(frame));
      expect(strict.success).toBe(true);
      expect(lean.success).toBe(true);
      if (lean.success && strict.success) {
        expect(lean.data).toEqual(strict.data);
      }
    }

    // Mutating a defaulted array/object on one parsed message must not leak into the next.
    const first = leanProtocolCodec.validateOutbound({
      type: "session",
      message: {
        type: "project.remove.response",
        payload: { requestId: "r1", projectId: "p1", accepted: true, error: null },
      },
    });
    const second = leanProtocolCodec.validateOutbound({
      type: "session",
      message: {
        type: "project.remove.response",
        payload: { requestId: "r2", projectId: "p1", accepted: true, error: null },
      },
    });
    expect(first.success && second.success).toBe(true);
    if (first.success && second.success) {
      const firstIds = (first.data as { message: { payload: { removedWorkspaceIds: string[] } } })
        .message.payload.removedWorkspaceIds;
      const secondIds = (second.data as { message: { payload: { removedWorkspaceIds: string[] } } })
        .message.payload.removedWorkspaceIds;
      firstIds.push("mutated");
      expect(secondIds).toEqual([]);
    }
  });

  it("applies protocol schema defaults matching strictProtocolCodec on inbound and status payloads", () => {
    const inboundCases: unknown[] = [
      {
        type: "create_agent_request",
        config: { provider: "claude", cwd: "/repo" },
        requestId: "req_in_1",
      },
      {
        type: "capture_terminal_request",
        terminalId: "term_1",
        requestId: "req_in_2",
      },
      {
        type: "close_items_request",
        requestId: "req_in_3",
      },
      {
        type: "paseo_worktree_archive_request",
        worktreePath: "/repo-wt",
        requestId: "req_in_4",
      },
      {
        type: "client_heartbeat",
        deviceType: "web",
        appVisible: true,
        focusedAgentId: null,
        lastActivityAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    for (const message of inboundCases) {
      expect(leanProtocolCodec.parseInbound(structuredClone(message))).toEqual(
        strictProtocolCodec.parseInbound(structuredClone(message)),
      );
    }

    const legacyAgentSnapshot = {
      id: "agent_created_1",
      provider: "claude",
      cwd: "/repo",
      model: "claude-sonnet",
      status: "idle",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      lastUserMessageAt: null,
      capabilities: {
        supportsStreaming: true,
        supportsSessionPersistence: true,
        supportsDynamicModes: true,
        supportsMcpServers: false,
        supportsReasoningStream: false,
        supportsToolInvocations: true,
      },
      currentModeId: null,
      availableModes: [],
      pendingPermissions: [],
      persistence: null,
      title: null,
      requiresAttention: false,
      attentionReason: null,
      attentionTimestamp: null,
      archivedAt: null,
    };
    const agentCreatedStatus = {
      status: "agent_created",
      agentId: "agent_created_1",
      requestId: "req_status_1",
      agent: legacyAgentSnapshot,
    };

    expect(leanProtocolCodec.parseAgentSnapshot(structuredClone(legacyAgentSnapshot))).toEqual(
      strictProtocolCodec.parseAgentSnapshot(structuredClone(legacyAgentSnapshot)),
    );
    expect(leanProtocolCodec.parseAgentCreatedStatus(structuredClone(agentCreatedStatus))).toEqual(
      strictProtocolCodec.parseAgentCreatedStatus(structuredClone(agentCreatedStatus)),
    );
  });
});

describe("createLeanHostClient", () => {
  it("completes a direct TCP handshake and RPC without loading strict validators or relay", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    wss.on("connection", (ws) => handleDirectServerConnection(ws));

    const client = createLeanHostClient(`127.0.0.1:${address.port}`, {
      clientId: "cid_lean_test",
      clientType: "cli",
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
      expect(client.getLastServerInfoMessage()?.serverId).toBe("srv_lean_test");
      const hosts = await client.listHosts();
      expect(hosts.hosts).toEqual([]);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("loads relay E2EE lazily when connecting to a pairing offer", async () => {
    const daemonKeys = generateKeyPair();
    const daemonPublicKeyB64 = exportPublicKey(daemonKeys.publicKey);
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    wss.on("connection", (ws) => {
      void handleRelayServerConnection(ws, daemonKeys);
    });

    const offerUrl = `relay://127.0.0.1:${address.port}/srv_relay_lean?key=${encodeURIComponent(daemonPublicKeyB64)}`;
    const client = createLeanHostClient(offerUrl, {
      clientId: "cid_relay_lean_test",
      clientType: "cli",
      reconnect: { enabled: false },
    });
    try {
      await client.connect();
      expect(client.getLastServerInfoMessage()?.serverId).toBe("srv_relay_lean");
    } finally {
      await client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("signs in as a host only when the Relay channel ends at the key the listener signed", async () => {
    const listener = generateDeviceKeypair();
    const listenerKeyB64 = exportPublicKey(generateKeyPair().publicKey);
    const channelKeys = generateKeyPair();
    const channelKeyB64 = exportPublicKey(channelKeys.publicKey);
    let signedKeyB64 = listenerKeyB64;
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const challenge = (hello: HostHello) => signedRelayChallenge(hello, listener, signedKeyB64);
    wss.on("connection", (ws) => {
      void handleRelayServerConnection(ws, channelKeys, challenge);
    });

    const link = `relay://127.0.0.1:${address.port}/srv_relay_lean?key=${encodeURIComponent(channelKeyB64)}&signingKey=${encodeURIComponent(listener.publicKeyB64)}`;
    const dial = () =>
      createLeanHostClient(link, {
        clientId: "cid_relay_host",
        reconnect: { enabled: false },
        dialingHost: {
          signingKey: generateDeviceKeypair(),
          serverId: "srv_dialer",
          label: "Dialer",
        },
        // Leaves the channel itself as the only witness of which key it ends at.
        pinnedDaemonPublicKeyB64: signedKeyB64,
      });
    const forwarded = dial();
    try {
      await expect(forwarded.connect()).rejects.toMatchObject({ code: "host_key_changed" });
      signedKeyB64 = channelKeyB64;
      const honest = dial();
      try {
        await honest.connect();
        expect(honest.getLastServerInfoMessage()?.serverId).toBe("srv_relay_lean");
      } finally {
        await honest.close();
      }
    } finally {
      await forwarded.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("does not open a client connection with a link that pairs two hosts", () => {
    const signingKey = generateDeviceKeypair().publicKeyB64;
    for (const query of ["pair=paseo_pair_x", `signingKey=${encodeURIComponent(signingKey)}`]) {
      expect(() =>
        createLeanHostClient(`tcp://127.0.0.1:6767?${query}`, { clientId: "cid_person" }),
      ).toThrow("This link pairs two hosts");
    }
  });

  it("dials routeId from relay://?route= without logging rt-* as serverId", async () => {
    const daemonKeys = generateKeyPair();
    const daemonPublicKeyB64 = exportPublicKey(daemonKeys.publicKey);
    const routeId = "rt-2nrmx77olntinarpfhkhs7win5pheswrd3tjcup6foc3uqkiz4dq";
    const dialedUrls: string[] = [];
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    wss.on("connection", (ws, req) => {
      dialedUrls.push(req.url ?? "");
      void handleRelayServerConnection(ws, daemonKeys);
    });

    const loggedLines: string[] = [];
    const logger = {
      debug: (obj: object) => loggedLines.push(JSON.stringify(obj)),
      info: (obj: object) => loggedLines.push(JSON.stringify(obj)),
      warn: (obj: object) => loggedLines.push(JSON.stringify(obj)),
      error: (obj: object) => loggedLines.push(JSON.stringify(obj)),
      child: () => logger,
    };

    const offerUrl = `relay://127.0.0.1:${address.port}/srv_relay_lean?key=${encodeURIComponent(daemonPublicKeyB64)}&route=${routeId}`;
    const client = createLeanHostClient(offerUrl, {
      clientId: "cid_relay_route_test",
      clientType: "cli",
      reconnect: { enabled: false },
      logger,
    });
    try {
      await client.connect();
      expect(client.getLastServerInfoMessage()?.serverId).toBe("srv_relay_lean");
      expect(dialedUrls[0]).toContain(`serverId=${routeId}`);
      expect(loggedLines.join("\n")).not.toContain(routeId);
    } finally {
      await client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it("discards malformed agent_update frames and still serves the next valid frame", async () => {
    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((resolve) => wss.once("listening", () => resolve()));
    const address = wss.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP address");
    const updatesBeforeHosts = [
      undefined,
      { kind: "upsert" },
      { kind: "remove", agentId: "valid" },
    ].map((payload) => ({ type: "agent_update", payload }));
    wss.on("connection", (ws) => handleDirectServerConnection(ws, updatesBeforeHosts));

    const warnLines: string[] = [];
    const logger = {
      debug: () => {},
      info: () => {},
      warn: (obj: object, msg?: string) => warnLines.push(`${JSON.stringify(obj)} ${msg ?? ""}`),
      error: () => {},
      child: () => logger,
    };
    const client = createLeanHostClient(`127.0.0.1:${address.port}`, {
      clientId: "cid_lean_malformed_test",
      clientType: "cli",
      reconnect: { enabled: false },
      logger,
    });
    try {
      await client.connect();
      const updates: string[] = [];
      client.on("agent_update", (message) => updates.push(message.payload.kind));
      const hosts = await client.listHosts();
      expect(updates).toEqual(["remove"]);
      expect(hosts.hosts).toEqual([]);
      expect(client.getLastServerInfoMessage()?.serverId).toBe("srv_lean_test");
      const warnings = warnLines.join("\n");
      expect(warnings).toContain("Message validation failed");
      expect(warnings).toContain("Discarding session message");
    } finally {
      await client.close();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
