import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { buildDeviceAuthTranscript, createMemoryDeviceKeyStore, createPaseoApi } from "./index.js";
import { generateDeviceKeypair, type DeviceKeypair, type DeviceKeyStore } from "./device-auth.js";
import {
  DaemonClient,
  DaemonConnectionError,
  DaemonHelloRejectedError,
  type DaemonTransport,
} from "./daemon-client.js";

function failProofWrite(mode: "throw" | "reject"): Promise<void> {
  if (mode === "throw") {
    throw new Error("proof write failed");
  }
  return Promise.reject(new Error("proof write rejected"));
}

function createFakeDeviceAuthTransport(options: {
  serverId?: string;
  daemonPublicKeyB64?: string;
  omitChallengeServerId?: boolean;
  /** An older (or open-mode) daemon: ignores device/invite and sends server_info directly. */
  legacyDaemon?: { omitCurrentAccount?: boolean };
  /** Accepts the proof but names no account in server_info. */
  omitAccountAfterProof?: boolean;
  /** Admits without enrolling anything, as a host with access control off does. */
  openHost?: boolean;
  features?: Record<string, boolean>;
  failProofSend?: "throw" | "reject";
  rejectWith?: { reason: string; accepts?: string[]; message?: string; closeCode?: number };
  onHello?: (hello: Record<string, unknown>) => void;
  onProof?: (proof: Record<string, unknown>) => void;
  onSession?: (
    msg: Record<string, unknown>,
    send: (frame: Record<string, unknown>) => void,
  ) => void;
}) {
  const sent: Array<Record<string, unknown>> = [];
  const serverId = options.serverId ?? "srv_test_123";
  const daemonPublicKeyB64 =
    options.daemonPublicKeyB64 ?? Buffer.from(ed25519.keygen().publicKey).toString("base64");
  const nonce = Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");
  let lastHelloPublicKeyB64: string | null = null;
  let attempts = 0;
  const transports: DaemonTransport[] = [];
  const closedTransports = new Set<DaemonTransport>();

  const serverInfoFrame = (withCurrentAccount: boolean) => ({
    type: "session",
    message: {
      type: "status",
      payload: {
        status: "server_info",
        serverId,
        hostname: "test-host",
        version: "0.24.0",
        ...(withCurrentAccount
          ? { currentAccount: { id: "acc_alice", label: "Alice", avatarRevision: null } }
          : {}),
        ...(options.openHost ? { currentCredentialId: null } : {}),
        features: {
          ownedSubscriptions: true,
          daemonAccounts: true,
          ...options.features,
        },
      },
    },
  });

  const factory = (): DaemonTransport => {
    attempts += 1;
    const openHandlers = new Set<() => void>();
    const closeHandlers = new Set<(event?: unknown) => void>();
    const errorHandlers = new Set<(event?: unknown) => void>();
    const messageHandlers = new Set<(data: unknown, isBinary: boolean) => void | Promise<void>>();
    let closed = false;

    const emit = (frame: Record<string, unknown>) => {
      queueMicrotask(() => {
        if (closed) return;
        const raw = JSON.stringify(frame);
        for (const handler of messageHandlers) {
          void handler(raw, false);
        }
      });
    };

    const rejectHello = (rejectWith: NonNullable<typeof options.rejectWith>) => {
      emit({
        type: "hello.rejected",
        reason: rejectWith.reason,
        ...(rejectWith.accepts ? { accepts: rejectWith.accepts } : {}),
        ...(rejectWith.message ? { message: rejectWith.message } : {}),
      });
      queueMicrotask(() => {
        transport.close(rejectWith.closeCode ?? 4401, rejectWith.reason);
      });
    };

    const transport: DaemonTransport = {
      onOpen(handler) {
        openHandlers.add(handler);
        queueMicrotask(() => {
          if (!closed) handler();
        });
        return () => openHandlers.delete(handler);
      },
      onClose(handler) {
        closeHandlers.add(handler);
        return () => closeHandlers.delete(handler);
      },
      onError(handler) {
        errorHandlers.add(handler);
        return () => errorHandlers.delete(handler);
      },
      onMessage(handler) {
        messageHandlers.add(handler);
        return () => messageHandlers.delete(handler);
      },
      send(data) {
        if (typeof data !== "string") return;
        const parsed = JSON.parse(data) as Record<string, unknown>;
        sent.push(parsed);

        if (parsed.type === "hello") {
          options.onHello?.(parsed);
          if (options.rejectWith) {
            rejectHello(options.rejectWith);
            return;
          }
          if (options.legacyDaemon) {
            emit(serverInfoFrame(options.legacyDaemon.omitCurrentAccount !== true));
            return;
          }
          const device = parsed.device as { publicKeyB64?: string } | undefined;
          lastHelloPublicKeyB64 = device?.publicKeyB64 ?? null;
          emit({
            type: "hello.challenge",
            nonce,
            daemonPublicKeyB64,
            ...(options.omitChallengeServerId ? {} : { serverId }),
          });
          return;
        }

        if (parsed.type === "hello.proof") {
          options.onProof?.(parsed);
          if (options.failProofSend) {
            return failProofWrite(options.failProofSend);
          }
          if (!lastHelloPublicKeyB64) {
            transport.close(4401, "Missing device key");
            return;
          }
          const transcript = buildDeviceAuthTranscript({
            serverId,
            daemonPublicKeyB64,
            nonce,
          });
          const sig = Buffer.from(String(parsed.signatureB64 ?? ""), "base64");
          const pub = Buffer.from(lastHelloPublicKeyB64, "base64");
          const valid = ed25519.verify(sig, transcript, pub, { zip215: false });
          if (!valid) {
            transport.close(4401, "Invalid signature");
            return;
          }
          emit(serverInfoFrame(options.omitAccountAfterProof !== true));
          return;
        }

        if (parsed.type === "session" && parsed.message && typeof parsed.message === "object") {
          options.onSession?.(parsed.message as Record<string, unknown>, emit);
        }
      },
      close(code, reason) {
        if (closed) return;
        closed = true;
        closedTransports.add(transport);
        for (const handler of closeHandlers) {
          handler({ code: code ?? 1000, reason: reason ?? "" });
        }
      },
    };
    transports.push(transport);
    return transport;
  };

  return {
    factory,
    allTransportsClosed: () =>
      transports.length > 0 && transports.every((open) => closedTransports.has(open)),
    dropConnection: () => transports.at(-1)?.close(1006, "drop"),
    sent,
    daemonPublicKeyB64,
    serverId,
    getAttempts: () => attempts,
  };
}

function createAccessControlFakeTransport() {
  let sendSessionFrame: ((frame: Record<string, unknown>) => void) | null = null;
  const handlers: Record<
    string,
    (msg: Record<string, unknown>, send: (frame: Record<string, unknown>) => void) => void
  > = {
    "access.status.get.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.status.get.response",
          payload: {
            requestId: msg.requestId,
            policy: {
              mode: "protected",
              relayRequiresAuth: true,
              updatedAt: "2026-12-18T00:00:00.000Z",
            },
            currentAccount: {
              id: "owner",
              service: false,
              label: "Owner",
              avatarRevision: null,
              permissions: ["access.manage", "workspace.read"],
            },
          },
        },
      }),
    "access.policy.set.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.policy.set.response",
          payload: {
            requestId: msg.requestId,
            policy: {
              mode: msg.mode,
              relayRequiresAuth: Boolean(msg.relayRequiresAuth),
              updatedAt: "2026-12-18T00:00:00.000Z",
            },
            enrolledCredentialId: "cred_1",
            disconnectedSessionCount: 0,
          },
        },
      }),
    "access.accounts.list.request": (msg, send) => {
      send({
        type: "session",
        message: {
          type: "access.accounts.list.response",
          payload: {
            requestId: msg.requestId,
            ...(msg.observe ? { subscriptionId: "sub_acc_1" } : {}),
            accounts: [{ id: "owner", service: false, label: "Owner", avatarRevision: null }],
            invitations: [],
          },
        },
      });
    },
    "access.account.upsert_external.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.account.upsert_external.response",
          payload: {
            requestId: msg.requestId,
            account: {
              id: "acc_ext",
              service: Boolean(msg.service),
              label: String(msg.label),
              permissions: msg.permissions as Array<"workspace.read">,
              avatarRevision: null,
              metadata: (msg.metadata as Record<string, string>) ?? {},
              createdAt: "2026-12-18T00:00:00.000Z",
              credentials: [],
            },
          },
        },
      }),
    "access.account.update.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.account.update.response",
          payload: {
            requestId: msg.requestId,
            account: {
              id: String(msg.accountId ?? "acc_1"),
              service: false,
              label: String(msg.label ?? "Alice"),
              avatarRevision: null,
            },
          },
        },
      }),
    "access.account.revoke.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.account.revoke.response",
          payload: { requestId: msg.requestId, accountId: msg.accountId, revoked: true },
        },
      }),
    "access.credential.revoke.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.credential.revoke.response",
          payload: { requestId: msg.requestId, credentialId: msg.credentialId, revoked: true },
        },
      }),
    "access.account.avatar.set.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.account.avatar.set.response",
          payload: {
            requestId: msg.requestId,
            accountId: msg.accountId ?? "owner",
            avatarRevision: "custom:abc",
          },
        },
      }),
    "access.account.avatar.get.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.account.avatar.get.response",
          payload: {
            requestId: msg.requestId,
            accountId: msg.accountId,
            avatarRevision: "custom:abc",
            avatar: { data: "AAAA", mimeType: "image/png" },
          },
        },
      }),
    "access.invitation.create.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.invitation.create.response",
          payload: {
            requestId: msg.requestId,
            invitation: {
              id: "inv_1",
              targetKind: msg.targetKind,
              targetAccountId: null,
              targetLabel: msg.targetLabel ?? null,
              targetPermissions: msg.targetPermissions ?? null,
              expiresAt: "2026-12-19T00:00:00.000Z",
              createdByAccountId: "owner",
              createdAt: "2026-12-18T00:00:00.000Z",
            },
            token: "tok_secret",
          },
        },
      }),
    "access.invitation.list.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.invitation.list.response",
          payload: { requestId: msg.requestId, invitations: [] },
        },
      }),
    "access.invitation.revoke.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "access.invitation.revoke.response",
          payload: { requestId: msg.requestId, invitationId: msg.invitationId, revoked: true },
        },
      }),
    "daemon.clients.list.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "daemon.clients.list.response",
          payload: {
            requestId: msg.requestId,
            sessions: [
              {
                sessionId: "sess_1",
                principalId: "acc_ext",
                accountId: "acc_ext",
                accountLabel: "Ada",
                isCurrentSession: false,
                name: "CLI",
                platform: "linux",
                clientType: "cli",
                appVersion: null,
                transport: "direct",
                connectedAt: "2026-01-01T00:00:00.000Z",
                servesHostLink: false,
                authMethod: "device_key",
                permissions: ["workspace.read"],
                socketCount: 1,
              },
            ],
          },
        },
      }),
    "access.session.evict.request": (msg, send) => {
      let evicted = 0;
      if (msg.accountId === "acc_ext" && msg.sessionId === undefined) evicted = 2;
      else if (msg.sessionId === "sess_1" && msg.accountId === undefined) evicted = 1;
      send({
        type: "session",
        message: {
          type: "access.session.evict.response",
          payload: { requestId: msg.requestId, evicted },
        },
      });
    },
    "subscription.release.request": (msg, send) =>
      send({
        type: "session",
        message: {
          type: "subscription.release.response",
          payload: { requestId: msg.requestId, subscriptionId: msg.subscriptionId },
        },
      }),
  };

  const base = createFakeDeviceAuthTransport({
    onSession(msg, send) {
      sendSessionFrame = send;
      handlers[String(msg.type)]?.(msg, send);
    },
  });

  return {
    ...base,
    emitAccountsChanged: () => {
      if (!sendSessionFrame) {
        throw new Error("No active session sender to emit access.accounts.changed");
      }
      sendSessionFrame({
        type: "session",
        message: {
          type: "access.accounts.changed",
          payload: {
            subscriptionId: "sub_acc_1",
            accounts: [
              { id: "owner", service: false, label: "Owner", avatarRevision: null },
              { id: "acc_1", service: false, label: "Alice", avatarRevision: null },
            ],
            invitations: [],
          },
        },
      });
    },
  };
}

describe("DaemonClient device authentication and access SDK", () => {
  const RETRY_DELAY_MS = 5;
  const clients: DaemonClient[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    while (clients.length > 0) {
      await clients.pop()?.close();
    }
  });

  it("performs hello -> hello.challenge -> hello.proof, consumes invite once, and reconnects without invite", async () => {
    const keyStore = createMemoryDeviceKeyStore();
    const expectedKey = await keyStore.getOrCreateKeypair();
    const onInviteConsumed = vi.fn();
    const fake = createFakeDeviceAuthTransport({});

    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_device_1",
      deviceKeyStore: keyStore,
      deviceLabel: "Alice's Laptop",
      invite: "inv_one_time_secret",
      onInviteConsumed,
      transportFactory: fake.factory,
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(client);

    await client.connect();
    expect(onInviteConsumed).toHaveBeenCalledTimes(1);
    expect(client.signedInAnew).toBe(true);
    expect(client.getLastServerInfoMessage()?.currentAccount).toEqual({
      id: "acc_alice",
      label: "Alice",
      avatarRevision: null,
    });
    expect(client.getLastServerInfoMessage()?.features?.daemonAccounts).toBe(true);

    const firstHello = fake.sent.find((frame) => frame.type === "hello");
    expect(firstHello?.capabilities).toMatchObject({ [CLIENT_CAPS.deviceAuth]: true });
    expect(firstHello?.device).toEqual({
      alg: "ed25519",
      publicKeyB64: expectedKey.publicKeyB64,
      label: "Alice's Laptop",
    });
    expect(firstHello?.invite).toBe("inv_one_time_secret");

    // Simulate reconnect by triggering a drop; next hello must omit consumed invite
    (
      client as unknown as {
        disposeTransport: (code?: number, reason?: string) => void;
        scheduleReconnect: (i: unknown) => void;
      }
    ).disposeTransport(1006, "drop");
    (client as unknown as { scheduleReconnect: (i: unknown) => void }).scheduleReconnect({
      reason: "drop",
      immediate: true,
    });
    await expect.poll(() => fake.getAttempts()).toBe(2);
    await expect.poll(() => client.isConnected).toBe(true);

    const hellos = fake.sent.filter((frame) => frame.type === "hello");
    expect(hellos).toHaveLength(2);
    expect(hellos[1]?.invite).toBeUndefined();
    expect(hellos[1]?.device).toEqual({
      alg: "ed25519",
      publicKeyB64: expectedKey.publicKeyB64,
      label: "Alice's Laptop",
    });
  });

  it("refuses to sign and closes cleanly when pinned daemonPublicKeyB64 mismatches hello.challenge", async () => {
    vi.useFakeTimers();
    const keyStore = createMemoryDeviceKeyStore();
    const pinnedDaemonPublicKeyB64 = Buffer.from(ed25519.keygen().publicKey).toString("base64");
    const fake = createFakeDeviceAuthTransport({});

    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_pinned_mismatch",
      deviceKeyStore: keyStore,
      pinnedDaemonPublicKeyB64,
      transportFactory: fake.factory,
      reconnect: { enabled: true, baseDelayMs: RETRY_DELAY_MS, maxDelayMs: RETRY_DELAY_MS },
    });
    clients.push(client);

    await expect(client.connect()).rejects.toBeInstanceOf(DaemonConnectionError);
    expect(fake.sent.some((frame) => frame.type === "hello.proof")).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 10);
    expect(fake.getAttempts()).toBe(1);
  });

  it.each([
    ["issues a challenge", undefined],
    ["issues no challenge", {}],
  ])(
    "signs nothing for a daemon acceptServerId turns down, when it %s",
    async (_name, legacyDaemon) => {
      vi.useFakeTimers();
      const onInviteConsumed = vi.fn();
      const asked: string[] = [];
      const fake = createFakeDeviceAuthTransport({ serverId: "srv_saved", legacyDaemon });
      const client = new DaemonClient({
        url: "ws://127.0.0.1:6767/ws",
        clientId: "cid_turned_down",
        deviceKeyStore: createMemoryDeviceKeyStore(),
        invite: "inv_one_time_secret",
        onInviteConsumed,
        acceptServerId: (serverId) => {
          asked.push(serverId);
          return false;
        },
        transportFactory: fake.factory,
        reconnect: { enabled: true, baseDelayMs: RETRY_DELAY_MS, maxDelayMs: RETRY_DELAY_MS },
      });
      clients.push(client);

      await expect(client.connect()).rejects.toBeInstanceOf(DaemonConnectionError);
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 10);

      expect(asked).toEqual(["srv_saved"]);
      expect(fake.sent.some((frame) => frame.type === "hello.proof")).toBe(false);
      expect(onInviteConsumed).not.toHaveBeenCalled();
      expect(client.getLastServerInfoMessage()).toBeNull();
      expect(fake.getAttempts()).toBe(1);
      expect(fake.allTransportsClosed()).toBe(true);
    },
  );

  it("does not ask acceptServerId again about a daemon it has signed in to", async () => {
    let answer = true;
    const fake = createFakeDeviceAuthTransport({});
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_accepted_once",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      acceptServerId: () => answer,
      transportFactory: fake.factory,
      reconnect: { enabled: true, baseDelayMs: RETRY_DELAY_MS, maxDelayMs: RETRY_DELAY_MS },
    });
    clients.push(client);
    await client.connect();

    answer = false;
    fake.dropConnection();

    await expect.poll(() => fake.getAttempts()).toBe(2);
    await expect.poll(() => client.isConnected).toBe(true);
  });

  it.each([
    "auth_required",
    "invalid_credential",
    "invalid_invite",
    "invite_expired",
    "account_revoked",
    "incompatible_protocol",
    "credential_revoked",
    "invite_used",
    "a_reason_from_a_newer_daemon",
  ])("stops reconnect loops on non-retryable hello.rejected reason=%s", async (reason) => {
    vi.useFakeTimers();
    const keyStore = createMemoryDeviceKeyStore();
    const fake = createFakeDeviceAuthTransport({
      rejectWith: { reason, accepts: ["device_auth", "invite"] },
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_rejected",
      deviceKeyStore: keyStore,
      transportFactory: fake.factory,
      reconnect: { enabled: true, baseDelayMs: RETRY_DELAY_MS, maxDelayMs: RETRY_DELAY_MS },
    });
    clients.push(client);

    const error = await client.connect().catch((err: unknown) => err);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 10);

    expect(error).toBeInstanceOf(DaemonHelloRejectedError);
    expect((error as DaemonHelloRejectedError).reason).toBe(reason);
    expect(fake.getAttempts()).toBe(1);
  });

  function createPerDaemonStore(saved: Map<string, DeviceKeypair>): DeviceKeyStore {
    return {
      getOrCreateKeypair: async (serverId) =>
        (serverId && saved.get(serverId)) || generateDeviceKeypair(),
      perDaemon: {
        createKeypair: generateDeviceKeypair,
        getKeypair: async (serverId) => saved.get(serverId) ?? null,
        saveKeypair: async (serverId, keypair) => {
          saved.set(serverId, keypair);
        },
      },
    };
  }

  async function redeemInvite(daemon: Parameters<typeof createFakeDeviceAuthTransport>[0]) {
    const previous = generateDeviceKeypair();
    const saved = new Map([["srv_test_123", previous]]);
    const offered: string[] = [];
    const fake = createFakeDeviceAuthTransport({
      ...daemon,
      onHello: (hello) => offered.push((hello.device as { publicKeyB64: string }).publicKeyB64),
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_enroll",
      serverId: "srv_test_123",
      deviceKeyStore: createPerDaemonStore(saved),
      deviceAuthMode: "enroll",
      invite: "paseo_inv_token",
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);
    await client.connect();
    return {
      previous: previous.publicKeyB64,
      offered: offered[0],
      saved: saved.get("srv_test_123")?.publicKeyB64,
    };
  }

  it("redeems an invitation with a new key, which replaces the saved one", async () => {
    const { previous, offered, saved } = await redeemInvite({});

    expect(offered).not.toBe(previous);
    expect(saved).toBe(offered);
  });

  it.each([
    ["admits it without asking for proof", { legacyDaemon: {} }],
    ["takes the proof but names no account", { omitAccountAfterProof: true }],
  ])("keeps the saved key when the daemon %s", async (_case, daemon) => {
    const { previous, saved } = await redeemInvite(daemon);

    expect(saved).toBe(previous);
  });

  /** A device that already has a key on this daemon, signing in with the password. */
  function createPasswordSignIn(
    daemon: Parameters<typeof createFakeDeviceAuthTransport>[0],
    reconnect: { enabled: boolean; baseDelayMs?: number; maxDelayMs?: number },
  ) {
    const previous = generateDeviceKeypair();
    const saved = new Map([["srv_test_123", previous]]);
    const hellos: { auth?: unknown; device: { publicKeyB64: string } }[] = [];
    const dialed: unknown[] = [];
    const fake = createFakeDeviceAuthTransport({
      ...daemon,
      onHello: (hello) => hellos.push(hello as (typeof hellos)[number]),
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_password",
      serverId: "srv_test_123",
      deviceKeyStore: createPerDaemonStore(saved),
      deviceAuthMode: "enroll",
      password: "owner-password",
      transportFactory: (options) => {
        dialed.push(options);
        return fake.factory();
      },
      reconnect,
    });
    clients.push(client);
    return { previous: previous.publicKeyB64, saved, hellos, dialed, fake, client };
  }

  async function signInWithPasswordThenReconnect(
    daemon: Parameters<typeof createFakeDeviceAuthTransport>[0],
  ) {
    const signIn = createPasswordSignIn(daemon, { enabled: true, baseDelayMs: 5, maxDelayMs: 5 });
    await signIn.client.connect();
    signIn.fake.dropConnection();
    await vi.waitFor(() => expect(signIn.hellos).toHaveLength(2));
    return signIn;
  }

  it("signs in with a new key once, then reconnects with that key and the password", async () => {
    const { previous, saved, hellos, dialed, client } = await signInWithPasswordThenReconnect({});
    const [signIn, reconnect] = hellos;

    expect(signIn.auth).toEqual({ kind: "password", password: "owner-password" });
    expect(signIn.device.publicKeyB64).not.toBe(previous);
    expect(reconnect.auth).toEqual({ kind: "password", password: "owner-password" });
    expect(reconnect.device.publicKeyB64).toBe(signIn.device.publicKeyB64);
    expect(saved.get("srv_test_123")?.publicKeyB64).toBe(signIn.device.publicKeyB64);
    expect(dialed[1]).toMatchObject({ headers: { Authorization: "Bearer owner-password" } });
    expect(client.signedInAnew).toBe(true);
  });

  it("goes back to the saved key, keeping the password, when the host stores nothing", async () => {
    const { previous, saved, hellos, client } = createPasswordSignIn(
      { openHost: true },
      { enabled: false },
    );

    await client.connect();

    expect(saved.get("srv_test_123")?.publicKeyB64).toBe(previous);
    expect(hellos).toHaveLength(2);
    expect(hellos[1].auth).toEqual({ kind: "password", password: "owner-password" });
    expect(hellos[1].device.publicKeyB64).toBe(previous);
    expect(client.signedInAnew).toBe(false);
  });

  it.each([
    ["is from before accounts", { legacyDaemon: {}, features: { daemonAccounts: false } }],
    ["takes the proof but names no account", { omitAccountAfterProof: true }],
  ])("keeps sending the password when the daemon %s", async (_case, daemon) => {
    const { previous, saved, hellos, client } = await signInWithPasswordThenReconnect(daemon);

    expect(hellos[1].auth).toEqual({ kind: "password", password: "owner-password" });
    expect(saved.get("srv_test_123")?.publicKeyB64).toBe(previous);
    expect(client.signedInAnew).toBe(false);
  });

  it("gates access.* methods on features.daemonAccounts", async () => {
    const keyStore = createMemoryDeviceKeyStore();
    const fake = createFakeDeviceAuthTransport({
      onSession(msg, send) {
        if (msg.type === "access.status.get.request") {
          send({
            type: "session",
            message: {
              type: "access.status.get.response",
              payload: {
                requestId: msg.requestId,
                policy: {
                  mode: "protected",
                  relayRequiresAuth: false,
                  updatedAt: "2026-12-18T00:00:00.000Z",
                },
                currentAccount: {
                  id: "owner",
                  service: false,
                  label: "Owner",
                  avatarRevision: null,
                  permissions: ["access.manage"],
                },
              },
            },
          });
        }
      },
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_access_sdk",
      deviceKeyStore: keyStore,
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);
    await client.connect();

    const status = await client.getAccessStatus();
    expect(status.policy.mode).toBe("protected");
    expect(status.currentAccount.id).toBe("owner");
  });

  it("refuses to sign when pinned serverId mismatches hello.challenge", async () => {
    vi.useFakeTimers();
    const keyStore = createMemoryDeviceKeyStore();
    const fake = createFakeDeviceAuthTransport({ serverId: "srv_actual" });

    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_server_mismatch",
      deviceKeyStore: keyStore,
      serverId: "srv_expected",
      transportFactory: fake.factory,
      reconnect: { enabled: true, baseDelayMs: RETRY_DELAY_MS, maxDelayMs: RETRY_DELAY_MS },
    });
    clients.push(client);

    await expect(client.connect()).rejects.toBeInstanceOf(DaemonConnectionError);
    expect(fake.sent.some((frame) => frame.type === "hello.proof")).toBe(false);
    await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 10);
    expect(fake.getAttempts()).toBe(1);
  });

  it("exercises every access.* SDK method and observeAccessAccounts", async () => {
    const keyStore = createMemoryDeviceKeyStore();
    const fake = createAccessControlFakeTransport();
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_access_all",
      deviceKeyStore: keyStore,
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);
    await client.connect();

    expect(
      (await client.setAccessPolicy({ mode: "protected", relayRequiresAuth: true })).policy.mode,
    ).toBe("protected");
    expect((await client.listAccessAccounts()).accounts).toHaveLength(1);

    const seenAccountCounts: number[] = [];
    const sub = client.observeAccessAccounts((snap) => {
      seenAccountCounts.push(snap.accounts.length);
    });
    await sub.ready;
    await expect.poll(() => seenAccountCounts).toEqual([1]);
    fake.emitAccountsChanged();
    await expect.poll(() => seenAccountCounts).toEqual([1, 2]);
    await sub.release();

    expect(
      (await client.updateAccessAccount({ accountId: "acc_1", label: "Ali" })).account.label,
    ).toBe("Ali");
    expect(
      (
        await client.setAccessAccountAvatar({
          accountId: "acc_1",
          source: { type: "upload", data: "AAAA" },
        })
      ).avatarRevision,
    ).toBe("custom:abc");
    expect((await client.getAccessAccountAvatar("acc_1")).avatar?.mimeType).toBe("image/png");
    expect(
      (await client.createAccessInvitation({ targetKind: "new_account", targetLabel: "Bob" }))
        .token,
    ).toBe("tok_secret");
    expect((await client.listAccessInvitations()).invitations).toEqual([]);
    expect((await client.revokeAccessInvitation("inv_1")).revoked).toBe(true);
    expect((await client.revokeAccessCredential("cred_1")).revoked).toBe(true);
    expect((await client.revokeAccessAccount("acc_1")).revoked).toBe(true);
  });

  it("rejects a daemon whose serverId differs from the configured one even when no challenge is issued", async () => {
    const onInviteConsumed = vi.fn();
    const fake = createFakeDeviceAuthTransport({
      serverId: "srv_impostor",
      legacyDaemon: {},
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_legacy_mismatch",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      serverId: "srv_expected",
      invite: "inv_one_time_secret",
      onInviteConsumed,
      transportFactory: fake.factory,
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(client);

    await expect(client.connect()).rejects.toBeInstanceOf(DaemonConnectionError);
    expect(onInviteConsumed).not.toHaveBeenCalled();
    expect(client.getLastServerInfoMessage()).toBeNull();
  });

  it("keeps the invitation when the daemon ignored it and sent no account", async () => {
    const onInviteConsumed = vi.fn();
    const fake = createFakeDeviceAuthTransport({
      legacyDaemon: { omitCurrentAccount: true },
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_legacy_ignored_invite",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      serverId: "srv_test_123",
      invite: "inv_one_time_secret",
      onInviteConsumed,
      transportFactory: fake.factory,
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(client);

    await client.connect();
    expect(onInviteConsumed).not.toHaveBeenCalled();

    fake.dropConnection();
    await expect.poll(() => fake.getAttempts()).toBe(2);
    await expect.poll(() => client.isConnected).toBe(true);
    const hellos = fake.sent.filter((frame) => frame.type === "hello");
    expect(hellos[1]?.invite).toBe("inv_one_time_secret");
    expect(onInviteConsumed).not.toHaveBeenCalled();
  });

  it("consumes the invitation once the daemon confirms the account", async () => {
    const onInviteConsumed = vi.fn();
    const fake = createFakeDeviceAuthTransport({ legacyDaemon: {} });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_confirmed_invite",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      serverId: "srv_test_123",
      invite: "inv_one_time_secret",
      onInviteConsumed,
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);

    await client.connect();
    expect(onInviteConsumed).toHaveBeenCalledTimes(1);
  });

  it("sends no device key and no device_auth capability when device authentication is disabled", async () => {
    const getOrCreateKeypair = vi.fn();
    const fake = createFakeDeviceAuthTransport({ legacyDaemon: {} });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_device_auth_off",
      deviceKeyStore: { getOrCreateKeypair },
      capabilities: { [CLIENT_CAPS.deviceAuth]: false },
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);

    await client.connect();

    const hello = fake.sent.find((frame) => frame.type === "hello");
    expect(getOrCreateKeypair).not.toHaveBeenCalled();
    expect(hello?.device).toBeUndefined();
    expect(hello?.capabilities).not.toHaveProperty(CLIENT_CAPS.deviceAuth, true);
  });

  it.each(["throw", "reject"] as const)(
    "fails connect() and closes the socket when the hello.proof write fails (%s)",
    async (failProofSend) => {
      const fake = createFakeDeviceAuthTransport({ failProofSend });
      const client = new DaemonClient({
        url: "ws://127.0.0.1:6767/ws",
        clientId: "cid_proof_write_failure",
        deviceKeyStore: createMemoryDeviceKeyStore(),
        transportFactory: fake.factory,
        reconnect: { enabled: false },
      });
      clients.push(client);

      await expect(client.connect()).rejects.toThrow(/proof write|Transport send failed/);

      await expect.poll(() => fake.allTransportsClosed()).toBe(true);
      expect(fake.getAttempts()).toBe(1);
    },
  );

  it("rejects observeAccessAccounts when subscriptions are not host-owned, without sending a request", async () => {
    const fake = createFakeDeviceAuthTransport({ features: { ownedSubscriptions: false } });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_legacy_subscriptions",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);
    await client.connect();

    await expect(client.observeAccessAccounts().ready).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    expect(
      fake.sent.filter(
        (frame) =>
          frame.type === "session" &&
          (frame.message as { type?: string } | undefined)?.type === "access.accounts.list.request",
      ),
    ).toEqual([]);
  });

  it("answers unsupported_capability before sending any access RPC to a host without daemon accounts", async () => {
    const fake = createFakeDeviceAuthTransport({ features: { daemonAccounts: false } });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_old_host",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);
    await client.connect();

    await expect(client.getAccessStatus()).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    await expect(client.listAccessAccounts()).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    await expect(client.observeAccessAccounts().ready).rejects.toMatchObject({
      code: "unsupported_capability",
    });
    const accessFrames = fake.sent.filter(
      (frame) =>
        frame.type === "session" &&
        String((frame.message as { type?: string } | undefined)?.type).startsWith("access."),
    );
    expect(accessFrames).toEqual([]);
  });

  it("delivers an access.accounts.changed frame that arrives right behind the subscription response", async () => {
    const fake = createFakeDeviceAuthTransport({
      onSession(msg, send) {
        if (msg.type !== "access.accounts.list.request") return;
        send({
          type: "session",
          message: {
            type: "access.accounts.list.response",
            payload: {
              requestId: msg.requestId,
              subscriptionId: "sub_early",
              accounts: [{ id: "owner", service: false, label: "Owner", avatarRevision: null }],
              invitations: [],
            },
          },
        });
        send({
          type: "session",
          message: {
            type: "access.accounts.changed",
            payload: {
              subscriptionId: "sub_early",
              accounts: [
                { id: "owner", service: false, label: "Owner", avatarRevision: null },
                { id: "acc_1", service: false, label: "Alice", avatarRevision: null },
              ],
              invitations: [],
            },
          },
        });
      },
    });
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_early_changed",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);
    await client.connect();

    const seenAccountCounts: number[] = [];
    client.observeAccessAccounts((snap) => seenAccountCounts.push(snap.accounts.length));

    await expect.poll(() => seenAccountCounts).toEqual([1, 2]);
  });

  it("exposes paseo.access control-plane helpers including upsertExternal and sessions.evict", async () => {
    const fake = createAccessControlFakeTransport();
    const client = new DaemonClient({
      url: "ws://127.0.0.1:6767/ws",
      clientId: "cid_access_sdk",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      transportFactory: fake.factory,
      reconnect: { enabled: false },
    });
    clients.push(client);
    await client.connect();

    const paseo = createPaseoApi(client);
    const status = await paseo.access.status();
    expect(status.currentAccount.id).toBe("owner");
    const policy = await paseo.access.setPolicy({ mode: "protected", relayRequiresAuth: true });
    expect(policy.mode).toBe("protected");

    const listed = await paseo.access.accounts.list();
    expect(listed.accounts).toHaveLength(1);
    const observedCounts: number[] = [];
    const unobserve = paseo.access.accounts.observe((snap) => {
      observedCounts.push(snap.accounts.length);
    });
    await expect.poll(() => observedCounts, { timeout: 10_000 }).toEqual([1]);
    fake.emitAccountsChanged();
    await expect.poll(() => observedCounts, { timeout: 10_000 }).toEqual([1, 2]);
    unobserve();
    const sentSessionMessages = () =>
      fake.sent
        .filter((frame) => frame.type === "session")
        .map((frame) => frame.message as Record<string, unknown>);
    await expect.poll(sentSessionMessages, { timeout: 10_000 }).toContainEqual(
      expect.objectContaining({
        type: "subscription.release.request",
        subscriptionId: "sub_acc_1",
      }),
    );

    const upserted = await paseo.access.accounts.upsertExternal({
      provider: "okta",
      subject: "usr_1",
      label: "Ada",
      permissions: ["workspace.read"],
      metadata: { role: "eng" },
    });
    expect(upserted.id).toBe("acc_ext");
    expect(upserted.label).toBe("Ada");
    expect(upserted.metadata).toEqual({ role: "eng" });

    const updated = await paseo.access.accounts.update("acc_ext", { label: "Ada M." });
    expect(updated.label).toBe("Ada M.");

    expect(await paseo.access.credentials.revoke("cred_1")).toEqual({ revoked: true });
    const invite = await paseo.access.invitations.create({
      targetKind: "new_account",
      targetLabel: "Bob",
      targetPermissions: ["workspace.read"],
    });
    expect(invite.token).toBe("tok_secret");
    expect(await paseo.access.invitations.list()).toEqual([]);
    expect(await paseo.access.invitations.revoke("inv_1")).toEqual({ revoked: true });

    const sessions = await paseo.access.sessions.list();
    expect(sessions).toHaveLength(1);
    expect(await paseo.access.sessions.evict({ accountId: "acc_ext" })).toEqual({ evicted: 2 });
    expect(await paseo.access.sessions.evict({ sessionId: "sess_1" })).toEqual({ evicted: 1 });
    expect(await paseo.access.accounts.revoke("acc_ext")).toEqual({ revoked: true });

    const messages = sentSessionMessages();
    for (const expected of [
      { type: "access.status.get.request" },
      { type: "access.policy.set.request", mode: "protected", relayRequiresAuth: true },
      { type: "access.accounts.list.request" },
      {
        type: "access.account.upsert_external.request",
        provider: "okta",
        subject: "usr_1",
        label: "Ada",
        permissions: ["workspace.read"],
        metadata: { role: "eng" },
      },
      { type: "access.account.update.request", accountId: "acc_ext", label: "Ada M." },
      { type: "access.credential.revoke.request", credentialId: "cred_1" },
      {
        type: "access.invitation.create.request",
        targetKind: "new_account",
        targetLabel: "Bob",
        targetPermissions: ["workspace.read"],
      },
      { type: "access.invitation.list.request" },
      { type: "access.invitation.revoke.request", invitationId: "inv_1" },
      { type: "daemon.clients.list.request" },
      { type: "access.session.evict.request", accountId: "acc_ext" },
      { type: "access.session.evict.request", sessionId: "sess_1" },
      { type: "access.account.revoke.request", accountId: "acc_ext" },
    ]) {
      expect(messages).toContainEqual(expect.objectContaining(expected));
    }
    await paseo.dispose();
  });
});
