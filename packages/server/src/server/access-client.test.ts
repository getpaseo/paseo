import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { ed25519 } from "@noble/curves/ed25519.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  createMemoryDeviceKeyStore,
  createPaseoApi,
  createPaseoClient,
  DaemonRpcError,
  type PaseoClientConfig,
} from "@getpaseo/client";
import {
  DaemonClient,
  DaemonConnectionError,
  DaemonHelloRejectedError,
} from "@getpaseo/client/internal/daemon-client";
import { createFileDeviceKeyStore } from "@getpaseo/client/node";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/access";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { hashDaemonPassword } from "./auth.js";
import { DaemonClient as LocalSocketClient } from "./test-utils/daemon-client.js";
import { createTestPaseoDaemon, type TestPaseoDaemon } from "./test-utils/paseo-daemon.js";

const PNG_1X1_B64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]).toString("base64");

describe("DaemonClient <-> AccessService end-to-end", () => {
  const daemons: TestPaseoDaemon[] = [];
  const clients: DaemonClient[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (clients.length > 0) {
      await clients.pop()?.close();
    }
    while (daemons.length > 0) {
      await daemons.pop()?.close();
    }
    while (tempDirs.length > 0) {
      await removeTempDir(tempDirs.pop()!);
    }
  });

  async function bootDaemon() {
    const handle = await createTestPaseoDaemon();
    daemons.push(handle);
    return handle;
  }

  test("redeems single-use invite via hello.challenge -> hello.proof, clears invite, reconnects with Ed25519 key, and exercises access.* SDK + observeAccessAccounts", async () => {
    const daemon = await bootDaemon();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const serverId = daemon.daemon.getServerId();

    const ownerDir = await createTempDir("paseo-owner-key-", { cleanup: "manual" });
    tempDirs.push(ownerDir);
    const ownerKeyStore = createFileDeviceKeyStore({ paseoHome: ownerDir });

    const ownerClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_owner_real",
      deviceKeyStore: ownerKeyStore,
      deviceLabel: "Owner Mac",
      transportFactory: undefined,
      reconnect: { enabled: false },
    });
    clients.push(ownerClient);
    await ownerClient.connect();

    expect(ownerClient.getLastServerInfoMessage()?.features?.daemonAccounts).toBe(true);
    expect(ownerClient.getLastServerInfoMessage()?.currentAccount).toEqual({
      id: "owner",
      label: "Owner",
      avatarRevision: null,
    });

    // Enable protected mode via SDK (enrolls ownerClient's Ed25519 key)
    const policyRes = await ownerClient.setAccessPolicy({ mode: "protected" });
    expect(policyRes.policy.mode).toBe("protected");
    expect(policyRes.enrolledCredentialId).toMatch(/^cred_/);

    const status = await ownerClient.getAccessStatus();
    expect(status.policy.mode).toBe("protected");
    expect(status.currentAccount.id).toBe("owner");

    // A new store over the same home signs in as the credential enrolled above
    const reloadedOwnerClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_owner_reloaded",
      deviceKeyStore: createFileDeviceKeyStore({ paseoHome: ownerDir }),
      reconnect: { enabled: false },
    });
    clients.push(reloadedOwnerClient);
    await reloadedOwnerClient.connect();
    expect(reloadedOwnerClient.getLastServerInfoMessage()?.currentCredentialId).toBe(
      policyRes.enrolledCredentialId,
    );
    await reloadedOwnerClient.close();

    // Subscribe to accounts with observeAccessAccounts
    const observedSnapshots: Array<{ accounts: number; invitations: number }> = [];
    const accountsSub = ownerClient.observeAccessAccounts();
    accountsSub.subscribe({
      snapshot: (snap) => {
        observedSnapshots.push({
          accounts: snap.accounts.length,
          invitations: snap.invitations?.length ?? 0,
        });
      },
      update: (msg) => {
        if (msg.type === "access.accounts.changed") {
          observedSnapshots.push({
            accounts: msg.payload.accounts.length,
            invitations: msg.payload.invitations?.length ?? 0,
          });
        }
      },
    });
    await accountsSub.ready;

    // Create & list invitations
    const createdInvite = await ownerClient.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
    });
    expect(createdInvite.token).toMatch(/^paseo_inv_[A-Za-z0-9_-]{32}$/);

    const listedInvites = await ownerClient.listAccessInvitations();
    expect(listedInvites.invitations.map((inv) => inv.id)).toContain(createdInvite.invitation.id);

    // Create & revoke an extra invitation
    const tempInvite = await ownerClient.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Temp",
      targetPermissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
    });
    const revokedInvite = await ownerClient.revokeAccessInvitation(tempInvite.invitation.id);
    expect(revokedInvite.revoked).toBe(true);

    // Alice connects with single-use invite
    const aliceKeyStore = createMemoryDeviceKeyStore();
    const onInviteConsumed = vi.fn();
    const aliceClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_alice_real",
      deviceKeyStore: aliceKeyStore,
      deviceLabel: "Alice Laptop",
      invite: createdInvite.token,
      onInviteConsumed,
      serverId,
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(aliceClient);

    await aliceClient.connect();
    expect(onInviteConsumed).toHaveBeenCalledTimes(1);
    const aliceAccountId = aliceClient.getLastServerInfoMessage()?.currentAccount?.id;
    expect(aliceAccountId).toMatch(/^acc_/);
    expect(aliceClient.getLastServerInfoMessage()?.currentAccount?.label).toBe("Alice");

    // Verify observeAccessAccounts saw Alice enrolled
    await expect
      .poll(() => observedSnapshots, { timeout: 10_000 })
      .toContainEqual(expect.objectContaining({ accounts: 2 }));

    // Close and reconnect Alice with a fresh DaemonClient using ONLY the same DeviceKeyStore (no invite!)
    await aliceClient.close();
    const aliceReconnectClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_alice_real_2",
      deviceKeyStore: aliceKeyStore,
      deviceLabel: "Alice Laptop",
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(aliceReconnectClient);
    await aliceReconnectClient.connect();
    expect(aliceReconnectClient.getLastServerInfoMessage()?.currentAccount?.id).toBe(
      aliceAccountId,
    );
    // The key alone admits the second connection; the spent invitation is not redeemed again.
    expect(onInviteConsumed).toHaveBeenCalledTimes(1);

    // Test account update & avatar set/get
    const updatedAlice = await aliceReconnectClient.updateAccessAccount({ label: "Alice M." });
    expect(updatedAlice.account.label).toBe("Alice M.");

    const avatarSet = await aliceReconnectClient.setAccessAccountAvatar({
      source: { type: "upload", data: PNG_1X1_B64 },
    });
    expect(avatarSet.avatarRevision).toMatch(/^custom:/);

    const fetchedAvatar = await ownerClient.getAccessAccountAvatar(aliceAccountId!);
    expect(fetchedAvatar.avatarRevision).toBe(avatarSet.avatarRevision);
    expect(fetchedAvatar.avatar?.mimeType).toBe("image/png");

    // Metadata written by a manager comes back from the directory; its subject never sees it
    await ownerClient.updateAccessAccount({
      accountId: aliceAccountId!,
      metadata: { unixUser: "alice" },
    });
    const accountsList = await ownerClient.listAccessAccounts();
    const aliceEntry = accountsList.accounts.find((acc) => acc.id === aliceAccountId);
    expect(aliceEntry).toMatchObject({ service: false, metadata: { unixUser: "alice" } });
    const aliceView = await aliceReconnectClient.listAccessAccounts();
    expect(aliceView.accounts.find((acc) => acc.id === aliceAccountId)).not.toHaveProperty(
      "metadata",
    );

    // Revoke Alice's credential -> Alice disconnects and reconnect is stopped by account/credential rejection
    expect(aliceEntry?.credentials).toHaveLength(1);
    const aliceCredId = aliceEntry!.credentials![0]!.id;

    const aliceDisconnectPromise = new Promise<void>((resolve) => {
      const unsub = aliceReconnectClient.subscribeConnectionStatus((state) => {
        if (state.status === "disconnected") {
          unsub();
          resolve();
        }
      });
    });

    const credRevoke = await ownerClient.revokeAccessCredential(aliceCredId);
    expect(credRevoke.revoked).toBe(true);
    await aliceDisconnectPromise;
    await expect
      .poll(() => aliceReconnectClient.helloRejection?.reason, { timeout: 10_000 })
      .toBe("credential_revoked");

    // Fresh attempt with the revoked credential receives credential_revoked and stops reconnects
    const rejectedClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_alice_revoked_cred",
      deviceKeyStore: aliceKeyStore,
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(rejectedClient);
    const err = await rejectedClient.connect().catch((caught: unknown) => caught);
    expect(err).toBeInstanceOf(DaemonHelloRejectedError);
    expect((err as DaemonHelloRejectedError).reason).toBe("credential_revoked");

    // Revoke Alice's account too
    const accRevoke = await ownerClient.revokeAccessAccount(aliceAccountId!);
    expect(accRevoke.revoked).toBe(true);

    await accountsSub.release();
  });

  test("a password sign-in saves a sign-in only for an SDK client that says it does not keep the password", async () => {
    const daemon = await createTestPaseoDaemon({
      auth: { password: hashDaemonPassword("host-password") },
    });
    daemons.push(daemon);
    const url = `ws://127.0.0.1:${daemon.port}/ws`;
    const owner = new LocalSocketClient({
      url,
      socketPath: daemon.ownerEndpoint,
      clientId: "cid_owner_on_host",
      reconnect: { enabled: false },
    });
    clients.push(owner);
    await owner.connect();
    const savedSignIns = async () => {
      const { accounts } = await owner.listAccessAccounts();
      return accounts.flatMap((account) => account.credentials ?? []).length;
    };
    const connect = async (config: Omit<PaseoClientConfig, "url" | "reconnect">) => {
      const client = createPaseoClient({ ...config, url, reconnect: { enabled: false } });
      const outcome = await client.connect().then(
        () => "connected",
        (error: { reason?: string }) => error.reason,
      );
      await client.close();
      return outcome;
    };

    // By default the client sends the password on every connection, and says so.
    const keeping = { clientId: "cid_keeps", deviceKeyStore: createMemoryDeviceKeyStore() };
    expect(await connect({ ...keeping, password: "host-password" })).toBe("connected");
    expect(await savedSignIns()).toBe(0);
    expect(await connect({ ...keeping, password: "host-password" })).toBe("connected");
    expect(await connect(keeping)).toBe("password_required");

    const forgetting = { clientId: "cid_forgets", deviceKeyStore: createMemoryDeviceKeyStore() };
    expect(
      await connect({
        ...forgetting,
        password: "host-password",
        capabilities: { [CLIENT_CAPS.keepsHostPassword]: false },
      }),
    ).toBe("connected");
    expect(await savedSignIns()).toBe(1);
    expect(await connect(forgetting)).toBe("connected");
  });

  test("rejects pinned daemonPublicKeyB64 mismatch before signing against real daemon", async () => {
    const daemon = await bootDaemon();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const wrongDaemonPublicKeyB64 = Buffer.from(ed25519.keygen().publicKey).toString("base64");
    const keyStore = createMemoryDeviceKeyStore();

    const client = new DaemonClient({
      url: wsUrl,
      clientId: "cid_wrong_pin",
      deviceKeyStore: keyStore,
      pinnedDaemonPublicKeyB64: wrongDaemonPublicKeyB64,
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(client);

    await expect(client.connect()).rejects.toBeInstanceOf(DaemonConnectionError);
  });

  /** A password-protected daemon whose owner has invited Alice, and a way to open more clients. */
  async function inviteAliceToProtectedDaemon() {
    const daemon = await createTestPaseoDaemon({
      auth: { password: hashDaemonPassword("host-password") },
    });
    daemons.push(daemon);
    const open = (options: Partial<ConstructorParameters<typeof DaemonClient>[0]>) => {
      const client = new DaemonClient({
        url: `ws://127.0.0.1:${daemon.port}/ws`,
        clientId: `cid_${clients.length}`,
        deviceKeyStore: createMemoryDeviceKeyStore(),
        reconnect: { enabled: false },
        ...options,
      });
      clients.push(client);
      return client;
    };
    const owner = open({ password: "host-password" });
    await owner.connect();
    const invite = await owner.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: [...ACCESS_PERMISSION_PRESETS.collaborator],
    });
    return { daemon, open, owner, invite };
  }

  test("an invitation stays pending when the client turns the daemon down, and is redeemed once it accepts", async () => {
    const { daemon, open, owner, invite } = await inviteAliceToProtectedDaemon();

    const asked: string[] = [];
    const turnsDown = open({
      invite: invite.token,
      acceptServerId: (serverId) => {
        asked.push(serverId);
        return false;
      },
    });
    await expect(turnsDown.connect()).rejects.toMatchObject({ code: "DAEMON_IDENTITY_MISMATCH" });
    expect(asked).toEqual([daemon.daemon.getServerId()]);
    const pending = await owner.listAccessInvitations();
    expect(pending.invitations.map((entry) => entry.id)).toEqual([invite.invitation.id]);

    const accepts = open({ invite: invite.token, acceptServerId: () => true });
    await accepts.connect();
    expect(accepts.getLastServerInfoMessage()?.currentAccount?.label).toBe("Alice");
  });

  test("a spent invite and a revoked device are each named, and only the device may fall back to a password", async () => {
    const { open, owner, invite } = await inviteAliceToProtectedDaemon();
    const refusalOf = (client: DaemonClient) =>
      client.connect().then(
        () => null,
        (error: unknown) => error as DaemonHelloRejectedError,
      );

    const aliceKeys = createMemoryDeviceKeyStore();
    const alice = open({ deviceKeyStore: aliceKeys, invite: invite.token });
    await alice.connect();
    const credentialId = alice.getLastServerInfoMessage()?.currentCredentialId;
    expect(credentialId).toMatch(/^cred_/);

    expect(await refusalOf(open({ invite: invite.token }))).toMatchObject({
      reason: "invite_used",
      accepts: ["invite"],
      message: "Invite already used",
    });

    await owner.revokeAccessCredential(credentialId!);
    expect(await refusalOf(open({ deviceKeyStore: aliceKeys }))).toMatchObject({
      reason: "credential_revoked",
      accepts: ["password", "device_auth", "invite"],
      message: "Device access revoked",
    });
  });

  test("stops reconnect loops on non-retryable hello.rejected (auth_required, invalid_invite) against real daemon", async () => {
    const daemon = await bootDaemon();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;

    // Enable protected mode via a local IPC owner client or device key client
    const ownerKeyStore = createMemoryDeviceKeyStore();
    const owner = new DaemonClient({
      url: wsUrl,
      clientId: "cid_owner",
      deviceKeyStore: ownerKeyStore,
      reconnect: { enabled: false },
    });
    clients.push(owner);
    await owner.connect();
    await owner.setAccessPolicy({ mode: "protected" });

    const unauthClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_unauth",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(unauthClient);

    const authErr = await unauthClient.connect().catch((caught: unknown) => caught);
    expect(authErr).toBeInstanceOf(DaemonHelloRejectedError);
    expect((authErr as DaemonHelloRejectedError).reason).toBe("auth_required");

    const badInviteClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_bad_invite",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      invite: "inv_bogus_token",
      reconnect: { enabled: true, baseDelayMs: 5, maxDelayMs: 5 },
    });
    clients.push(badInviteClient);

    const inviteErr = await badInviteClient.connect().catch((caught: unknown) => caught);
    expect(inviteErr).toBeInstanceOf(DaemonHelloRejectedError);
    expect((inviteErr as DaemonHelloRejectedError).reason).toBe("invalid_invite");
  });

  test("paseo.access.accounts.upsertExternal, accounts.revoke, and sessions.evict work live over WebSocket", async () => {
    const daemon = await bootDaemon();
    const wsUrl = `ws://127.0.0.1:${daemon.port}/ws`;
    const serverId = daemon.daemon.getServerId();

    const waitForDisconnect = (client: DaemonClient) =>
      new Promise<void>((resolve) => {
        const unsub = client.subscribeConnectionStatus((state) => {
          if (state.status === "disconnected") {
            unsub();
            resolve();
          }
        });
      });

    const connectMobileClient = async (opts: {
      clientId: string;
      deviceKeyStore: ReturnType<typeof createMemoryDeviceKeyStore>;
      deviceLabel: string;
      invite?: string;
    }) => {
      const client = new DaemonClient({
        url: wsUrl,
        clientId: opts.clientId,
        clientType: "mobile",
        deviceKeyStore: opts.deviceKeyStore,
        deviceLabel: opts.deviceLabel,
        ...(opts.invite ? { invite: opts.invite, serverId } : {}),
        reconnect: { enabled: false },
      });
      clients.push(client);
      await client.connect();
      return client;
    };

    const ownerClient = new DaemonClient({
      url: wsUrl,
      clientId: "cid_owner_paseo_access",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      deviceLabel: "Owner",
      reconnect: { enabled: false },
    });
    clients.push(ownerClient);
    await ownerClient.connect();
    const ownerApi = createPaseoApi(ownerClient);
    await ownerApi.access.setPolicy({ mode: "protected" });

    // Upsert external account (create) and invite Ada onto it
    const ada = await ownerApi.access.accounts.upsertExternal({
      provider: "okta",
      subject: "usr_ada",
      label: "Ada",
      permissions: ["workspace.read"],
      metadata: { unixUser: "ada" },
    });
    expect(ada.id).toMatch(/^acc_/);
    expect(ada.permissions).toEqual(["workspace.read"]);
    expect(ada.metadata).toEqual({ unixUser: "ada" });

    const adaInvite = await ownerApi.access.invitations.create({
      targetKind: "existing_account",
      targetAccountId: ada.id,
    });
    const adaKeyStore = createMemoryDeviceKeyStore();
    const adaClient = await connectMobileClient({
      clientId: "cid_ada_live",
      deviceKeyStore: adaKeyStore,
      deviceLabel: "Ada Laptop",
      invite: adaInvite.token,
    });
    const adaApi = createPaseoApi(adaClient);

    // Before upgrade, workspace.write is denied
    await expect(adaClient.createNetworkTunnelTicket()).rejects.toMatchObject({
      code: "access_denied",
    });

    // Upsert external account live-updates Ada's active session permissions without disconnect
    const upgraded = await ownerApi.access.accounts.upsertExternal({
      provider: "okta",
      subject: "usr_ada",
      label: "Ada Lovelace",
      permissions: ["workspace.read", "workspace.write"],
      metadata: { unixUser: "ada", team: "core" },
    });
    expect(upgraded.id).toBe(ada.id);
    expect(upgraded.label).toBe("Ada Lovelace");

    await expect
      .poll(
        async () => {
          try {
            return (await adaClient.createNetworkTunnelTicket()).ticket;
          } catch (err) {
            if (err instanceof DaemonRpcError && err.code === "access_denied") {
              return null;
            }
            throw err;
          }
        },
        { timeout: 10_000 },
      )
      .toEqual(expect.any(String));

    // Create a delegated manager who CANNOT evict owner sessions, but CAN evict Ada
    const manager = await ownerApi.access.accounts.upsertExternal({
      provider: "okta",
      subject: "usr_mgr",
      label: "Manager",
      permissions: ["access.manage", "daemon.read", "workspace.read"],
    });
    const mgrInvite = await ownerApi.access.invitations.create({
      targetKind: "existing_account",
      targetAccountId: manager.id,
    });
    const mgrClient = await connectMobileClient({
      clientId: "cid_mgr_live",
      deviceKeyStore: createMemoryDeviceKeyStore(),
      deviceLabel: "Manager Laptop",
      invite: mgrInvite.token,
    });
    const mgrApi = createPaseoApi(mgrClient);

    const sessionsBefore = await ownerApi.access.sessions.list();
    const ownerSession = sessionsBefore.find((s) => s.accountId === "owner");
    const adaSession = sessionsBefore.find((s) => s.accountId === ada.id);
    expect(ownerSession).toBeDefined();
    expect(adaSession).toBeDefined();

    await expect(mgrApi.access.sessions.evict({ accountId: "owner" })).rejects.toMatchObject({
      code: "permission_denied",
    });
    await expect(
      mgrApi.access.sessions.evict({ sessionId: ownerSession!.sessionId }),
    ).rejects.toMatchObject({ code: "permission_denied" });

    // Evict Ada's session by sessionId via manager -> disconnects immediately
    const adaDisconnected1 = waitForDisconnect(adaClient);
    await expect(
      mgrApi.access.sessions.evict({ sessionId: adaSession!.sessionId }),
    ).resolves.toEqual({ evicted: 1 });
    await adaDisconnected1;
    const hasAdaSession = async () => {
      const list = await ownerApi.access.sessions.list();
      return list.some((s) => s.accountId === ada.id);
    };
    await expect.poll(hasAdaSession, { timeout: 10_000 }).toBe(false);
    // Grace-period session is already gone
    await expect(
      ownerApi.access.sessions.evict({ sessionId: adaSession!.sessionId }),
    ).resolves.toEqual({ evicted: 0 });

    // Ada reconnects with her enrolled device key, then sessions.evict({ accountId }) disconnects her
    const adaClient2 = await connectMobileClient({
      clientId: "cid_ada_live_2",
      deviceKeyStore: adaKeyStore,
      deviceLabel: "Ada Laptop",
    });
    const adaDisconnected2 = waitForDisconnect(adaClient2);
    await expect(ownerApi.access.sessions.evict({ accountId: ada.id })).resolves.toEqual({
      evicted: 1,
    });
    await adaDisconnected2;

    // Ada reconnects again, then accounts.revoke disconnects her immediately and blocks reconnect
    const adaClient3 = await connectMobileClient({
      clientId: "cid_ada_live_3",
      deviceKeyStore: adaKeyStore,
      deviceLabel: "Ada Laptop",
    });
    const adaDisconnected3 = waitForDisconnect(adaClient3);
    await expect(ownerApi.access.accounts.revoke(ada.id)).resolves.toEqual({ revoked: true });
    await adaDisconnected3;

    // Revoked external account cannot be reactivated without allowReactivate: true
    await expect(
      ownerApi.access.accounts.upsertExternal({
        provider: "okta",
        subject: "usr_ada",
        label: "Ada",
        permissions: ["workspace.read"],
      }),
    ).rejects.toMatchObject({ code: "account_revoked" });

    const reactivated = await ownerApi.access.accounts.upsertExternal({
      provider: "okta",
      subject: "usr_ada",
      label: "Ada Rejoined",
      permissions: ["workspace.read"],
      allowReactivate: true,
    });
    expect(reactivated.id).toBe(ada.id);
    expect(reactivated.label).toBe("Ada Rejoined");

    await adaApi.dispose();
    await mgrApi.dispose();
    await ownerApi.dispose();
  });
});
