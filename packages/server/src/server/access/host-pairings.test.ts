import { ed25519 } from "@noble/curves/ed25519.js";
import { generateDeviceKeypair, type DeviceKeypair } from "@getpaseo/client/node";
import { CLIENT_CAPS } from "@getpaseo/protocol/client-capabilities";
import { buildHostAuthTranscript } from "@getpaseo/protocol/device-auth-transcript";
import type { AccessAccountEntry, WSHelloMessage } from "@getpaseo/protocol/messages";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { OWNER_PERMISSIONS, type DaemonPermission } from "../authorization/index.js";
import { openDaemonDatabase } from "../database/index.js";
import {
  AccessService,
  accessSchema,
  type AccessCallerContext,
  type AccessChangeEvent,
  type AccessDeviceProof,
} from "./index.js";

const OWNER: AccessCallerContext = { accountId: "owner", permissions: OWNER_PERMISSIONS };
const SERVER_ID = "srv_listener";
const DIALER_NONCE = "dialer-nonce";

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

async function createHost() {
  const paseoHome = await createTempDir("paseo-host-pairings-", { cleanup: "manual" });
  const database = openDaemonDatabase({
    path: ":memory:",
    modules: [accessSchema],
    logger: pino({ level: "silent" }),
  });
  cleanups.push(async () => {
    database.close();
    await removeTempDir(paseoHome);
  });
  const passwordStore = new DaemonPasswordStore();
  const clock = { now: new Date("2027-01-01T00:00:00.000Z") };
  const access = new AccessService({
    database,
    paseoHome,
    serverId: SERVER_ID,
    daemonPublicKeyB64: generateDeviceKeypair().publicKeyB64,
    hostSigningKey: generateDeviceKeypair(),
    passwordStore,
    now: () => clock.now,
  });
  const events: AccessChangeEvent[] = [];
  access.subscribe((event) => events.push(event));
  return {
    access,
    database,
    passwordStore,
    pairings: access.hostPairings,
    events,
    /** Later writes are told apart by their time. */
    passTime(ms = 1000) {
      clock.now = new Date(clock.now.getTime() + ms);
    },
  };
}

type Host = Awaited<ReturnType<typeof createHost>>;

interface Dialer {
  key: DeviceKeypair;
  serverId: string;
}

function createDialer(serverId = "srv_dialer"): Dialer {
  return { key: generateDeviceKeypair(), serverId };
}

function createToken(
  { pairings }: Host,
  input: Partial<Parameters<typeof pairings.createToken>[1]> = {},
) {
  return pairings.createToken(OWNER, { permissions: [], expiresInMs: 60_000, ...input });
}

function redeem({ pairings }: Host, dialer: Dialer, token: string) {
  return pairings.redeemToken({
    token,
    serverId: dialer.serverId,
    signingKeyB64: dialer.key.publicKeyB64,
  });
}

/** Dials the way a host does, and says how the listener answered. */
async function dial(
  { access }: Host,
  dialer: Dialer,
  options: {
    token?: string;
    label?: string;
    asDevice?: boolean;
    /** What an ordinary device may add to its hello. */
    credentials?: Pick<WSHelloMessage, "auth" | "invite">;
  } = {},
) {
  const hello: WSHelloMessage = {
    type: "hello",
    clientId: "cid_host",
    clientType: "cli",
    protocolVersion: 1,
    device: { alg: "ed25519", publicKeyB64: dialer.key.publicKeyB64 },
    ...(options.asDevice ? {} : { hostAuth: { nonce: DIALER_NONCE } }),
    ...options.credentials,
    capabilities: { [CLIENT_CAPS.deviceAuth]: true },
  };
  const challenged = await access.resolveHello({ hello });
  if (challenged.kind !== "challenge") return challenged;
  const proof: AccessDeviceProof = {
    ...challenged.proof,
    ...(options.token
      ? {
          hostPairing: {
            token: options.token,
            serverId: dialer.serverId,
            label: options.label,
          },
        }
      : {}),
  };
  return access.resolveHello({ hello, proof });
}

describe("pairing a host", () => {
  test("gives the host an account of its own with the permissions it was granted", async () => {
    const host = await createHost();
    const dialer = createDialer();

    const pairing = host.pairings.enrollPeer({
      serverId: dialer.serverId,
      signingKeyB64: dialer.key.publicKeyB64,
      label: "Build box",
      permissions: ["workspace.read"],
    });

    expect(pairing).toMatchObject({ serverId: "srv_dialer", label: "Build box" });
    expect(pairing.accountId).toMatch(/^acc_/);
    expect(host.pairings.byServerId("srv_dialer")).toEqual(pairing);
    expect(host.pairings.byAccount(pairing.accountId)).toEqual(pairing);
    expect(host.access.resolveAccount(pairing.accountId)).toMatchObject({
      service: true,
      label: "Build box",
      permissions: ["workspace.read"],
    });
    expect(await dial(host, dialer)).toMatchObject({
      kind: "admitted",
      admission: { accountId: pairing.accountId, permissions: ["workspace.read"] },
    });
  });

  test("is done once for the same host and key", async () => {
    const host = await createHost();
    const peer = {
      serverId: "srv_dialer",
      signingKeyB64: generateDeviceKeypair().publicKeyB64,
      permissions: [],
    };

    const first = host.pairings.enrollPeer(peer);

    expect(host.pairings.enrollPeer(peer)).toEqual(first);
    expect(host.events.filter((event) => event.kind === "account_created")).toHaveLength(1);
  });

  test("refuses a paired host's server ID under another key, and its key under another ID", async () => {
    const host = await createHost();
    const { publicKeyB64 } = generateDeviceKeypair();
    host.pairings.enrollPeer({ serverId: "srv_a", signingKeyB64: publicKeyB64, permissions: [] });

    for (const peer of [
      { serverId: "srv_a", signingKeyB64: generateDeviceKeypair().publicKeyB64 },
      { serverId: "srv_b", signingKeyB64: publicKeyB64 },
    ]) {
      expect(() => host.pairings.enrollPeer({ ...peer, permissions: [] })).toThrow(
        "srv_a is already paired",
      );
    }
  });

  test("refuses this host itself", async () => {
    const host = await createHost();

    expect(() =>
      host.pairings.enrollPeer({
        serverId: SERVER_ID,
        signingKeyB64: generateDeviceKeypair().publicKeyB64,
        permissions: [],
      }),
    ).toThrow("A host cannot pair with itself");
  });

  test("refuses a key that signs a person in, and stores nothing", async () => {
    const host = await createHost();
    const dialer = createDialer();
    const { token: invite } = host.access.createInvitation(OWNER, {
      targetKind: "existing_account",
      targetAccountId: "owner",
    });
    const hello: WSHelloMessage = {
      type: "hello",
      clientId: "cid_person",
      clientType: "cli",
      protocolVersion: 1,
      invite,
      device: { alg: "ed25519", publicKeyB64: dialer.key.publicKeyB64 },
      capabilities: { [CLIENT_CAPS.deviceAuth]: true },
    };
    const challenged = await host.access.resolveHello({ hello });
    if (challenged.kind !== "challenge") throw new Error("Expected a challenge");
    await host.access.resolveHello({ hello, proof: challenged.proof });
    const { pairingToken, token } = createToken(host);

    expect(redeem(host, dialer, token)).toMatchObject({
      kind: "rejected",
      reason: "invalid_credential",
    });
    expect(await dial(host, dialer)).toMatchObject({ kind: "rejected" });
    expect(host.access.listAccounts(OWNER).accounts).toHaveLength(1);
    expect(host.pairings.listTokens(OWNER)).toEqual([pairingToken]);
  });
});

describe("removing a host", () => {
  test("revokes its account and key, and the same host can pair again", async () => {
    const host = await createHost();
    const dialer = createDialer();
    const peer = {
      serverId: dialer.serverId,
      signingKeyB64: dialer.key.publicKeyB64,
      permissions: [],
    };
    const first = host.pairings.enrollPeer(peer);

    expect(await host.pairings.remove(dialer.serverId)).toBe(true);

    expect(host.pairings.byServerId(dialer.serverId)).toBeNull();
    expect(host.events).toContainEqual({ kind: "account_revoked", accountId: first.accountId });
    expect(await dial(host, dialer)).toMatchObject({
      kind: "rejected",
      reason: "credential_revoked",
    });
    expect(await host.pairings.remove(dialer.serverId)).toBe(false);

    const second = host.pairings.enrollPeer(peer);
    expect(second.accountId).not.toBe(first.accountId);
    expect(await dial(host, dialer)).toMatchObject({
      kind: "admitted",
      admission: { accountId: second.accountId },
    });
  });

  test.each<[string, (host: Host, account: AccessAccountEntry) => unknown]>([
    ["account", ({ access }, account) => access.revokeAccount(OWNER, account.id)],
    [
      "credential",
      ({ access }, account) => access.revokeCredential(OWNER, account.credentials![0]!.id),
    ],
  ])("happens too when its %s is revoked", async (_name, revoke) => {
    const host = await createHost();
    const dialer = createDialer();
    const { accountId } = host.pairings.enrollPeer({
      serverId: dialer.serverId,
      signingKeyB64: dialer.key.publicKeyB64,
      permissions: [],
    });
    const entry = host.access.listAccounts(OWNER).accounts.find(({ id }) => id === accountId);

    await revoke(host, entry!);

    expect(host.pairings.byServerId(dialer.serverId)).toBeNull();
    expect(host.events).toContainEqual(
      expect.objectContaining({ kind: "account_revoked", accountId }),
    );
    expect(host.access.listAccounts(OWNER).accounts.map(({ id }) => id)).toEqual(["owner"]);
  });
});

describe("a paired host's account", () => {
  async function createPairedHost() {
    const host = await createHost();
    const dialer = createDialer();
    const pairing = host.pairings.enrollPeer({
      serverId: dialer.serverId,
      signingKeyB64: dialer.key.publicKeyB64,
      permissions: ["workspace.read"],
    });
    return { host, dialer, pairing };
  }

  /** Puts a second key on the account, which no supported path does. */
  function addSecondKey(host: Host, accountId: string): { key: DeviceKeypair; id: string } {
    const key = generateDeviceKeypair();
    const id = "cred_second";
    const nowIso = new Date().toISOString();
    host.database.write((sql) =>
      sql.run(
        "INSERT INTO device_credentials (id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at) " +
          "VALUES (?, ?, 'ed25519', ?, 'second', 'cli', ?, ?)",
        id,
        accountId,
        key.publicKeyB64,
        nowIso,
        nowIso,
      ),
    );
    return { key, id };
  }

  test("takes no invitation for another device", async () => {
    const { host, pairing } = await createPairedHost();

    expect(() =>
      host.access.createInvitation(OWNER, {
        targetKind: "existing_account",
        targetAccountId: pairing.accountId,
      }),
    ).toThrow("cannot add another device");
    expect(host.access.listInvitations(OWNER)).toEqual([]);
  });

  test("is entered only as a host, whatever else the key comes with", async () => {
    const { host, dialer, pairing } = await createPairedHost();
    const refused = { kind: "rejected", reason: "invalid_credential" };
    const { token: invite } = host.access.createInvitation(OWNER, {
      targetKind: "new_account",
      targetLabel: "Sam",
      targetPermissions: ["workspace.read"],
    });

    expect(await dial(host, dialer, { asDevice: true })).toMatchObject(refused);
    expect(await dial(host, dialer, { asDevice: true, credentials: { invite } })).toMatchObject(
      refused,
    );
    await host.passwordStore.setPassword({
      password: "correct-password",
      isLocalCredential: true,
    });
    const auth = { kind: "password" as const, password: "correct-password" };
    expect(await dial(host, dialer, { asDevice: true, credentials: { auth } })).toMatchObject(
      refused,
    );

    expect(host.pairings.byServerId(dialer.serverId)).toEqual(pairing);
    expect(host.access.listInvitations(OWNER)).toHaveLength(1);
    expect(await dial(host, dialer)).toMatchObject({
      kind: "admitted",
      admission: { accountId: pairing.accountId },
    });
  });

  test("cannot be entered or removed through a key that is not the host's", async () => {
    const { host, dialer, pairing } = await createPairedHost();
    const second = addSecondKey(host, pairing.accountId);
    const other = { key: second.key, serverId: dialer.serverId };

    expect(await dial(host, other)).toMatchObject({ kind: "rejected" });
    expect(await dial(host, other, { asDevice: true })).toMatchObject({ kind: "rejected" });

    expect(host.access.revokeCredential(OWNER, second.id)).toMatchObject({ revoked: true });
    expect(host.pairings.byServerId(dialer.serverId)).toEqual(pairing);
    expect(await dial(host, dialer)).toMatchObject({ kind: "admitted" });
  });
});

describe("pairing tokens", () => {
  test("pair one host, and answer that host the same when it asks again", async () => {
    const host = await createHost();
    const dialer = createDialer();
    const { pairingToken, token } = createToken(host, { permissions: ["workspace.read"] });

    const first = redeem(host, dialer, token);

    expect(pairingToken.id).toMatch(/^pair_/);
    expect(first).toMatchObject({
      kind: "paired",
      pairing: { serverId: "srv_dialer", label: "srv_dialer", pairedByTokenId: pairingToken.id },
    });
    expect(redeem(host, dialer, token)).toEqual({ ...first, created: false });
    expect(redeem(host, createDialer("srv_other"), token)).toMatchObject({
      kind: "rejected",
      reason: "invite_used",
    });
    expect(host.pairings.listTokens(OWNER)).toEqual([]);
  });

  test("that are reusable pair any number of hosts and count them", async () => {
    const host = await createHost();
    const { token } = createToken(host, { name: "Fleet", reusable: true, expiresInMs: null });
    const first = createDialer("srv_1");

    for (const dialer of [first, first, createDialer("srv_2")]) {
      expect(redeem(host, dialer, token).kind).toBe("paired");
    }

    expect(host.pairings.listTokens(OWNER)).toMatchObject([
      { name: "Fleet", reusable: true, usesCount: 2, expiresAt: null, permissions: [] },
    ]);
  });

  test.each([
    ["in the same instant", 0],
    ["after the clock moved back", -60_000],
    ["later", 1000],
  ])("do not let a host removed %s back in, and the next token does", async (_when, ms) => {
    const host = await createHost();
    const dialer = createDialer();
    const { token } = createToken(host, { reusable: true, expiresInMs: null });
    redeem(host, dialer, token);
    host.passTime(ms);
    await host.pairings.remove(dialer.serverId);

    expect(redeem(host, dialer, token)).toMatchObject({
      kind: "rejected",
      reason: "credential_revoked",
    });
    expect(redeem(host, createDialer("srv_other"), token).kind).toBe("paired");
    host.passTime(ms);
    expect(redeem(host, dialer, createToken(host).token).kind).toBe("paired");
  });

  test("tell a removed host that it was removed, even when its token is spent", async () => {
    const host = await createHost();
    const dialer = createDialer();
    const { token } = createToken(host);
    redeem(host, dialer, token);
    host.passTime();
    await host.pairings.remove(dialer.serverId);

    expect(redeem(host, dialer, token)).toMatchObject({ reason: "credential_revoked" });
    expect(redeem(host, createDialer(), token)).toMatchObject({ reason: "invite_used" });
  });

  test("stop working once they expire or are revoked", async () => {
    const host = await createHost();
    const expiring = createToken(host, { expiresInMs: 1000 });
    const revoked = createToken(host);

    expect(host.pairings.revokeToken(OWNER, revoked.pairingToken.id)).toBe(true);
    expect(host.pairings.revokeToken(OWNER, revoked.pairingToken.id)).toBe(false);
    host.passTime(1000);

    expect(redeem(host, createDialer(), expiring.token)).toMatchObject({
      reason: "invite_expired",
    });
    expect(redeem(host, createDialer(), revoked.token)).toMatchObject({ reason: "invite_used" });
    expect(redeem(host, createDialer(), "paseo_pair_unknown")).toMatchObject({
      reason: "invalid_invite",
    });
    expect(host.pairings.listTokens(OWNER)).toEqual([]);
  });

  test("without chosen permissions pair nothing and stay usable", async () => {
    const host = await createHost();
    const { pairingToken, token } = createToken(host, { permissions: null });

    expect(redeem(host, createDialer(), token)).toMatchObject({
      kind: "rejected",
      reason: "auth_required",
    });
    expect(host.pairings.listTokens(OWNER)).toEqual([pairingToken]);
  });

  test("grant no more than their issuer holds, when issued and when used", async () => {
    const host = await createHost();
    const managerPermissions: DaemonPermission[] = ["access.manage", "workspace.read"];
    const { account } = host.access.upsertExternalAccount(OWNER, {
      provider: "test",
      subject: "manager",
      label: "Manager",
      permissions: managerPermissions,
    });
    const manager = { accountId: account.id, permissions: managerPermissions };
    const issue = (permissions: DaemonPermission[]) =>
      host.pairings.createToken(manager, { permissions, expiresInMs: null });

    expect(() => issue(["daemon.manage"])).toThrow("Caller lacks permission to grant");
    const { token } = issue(["workspace.read"]);
    host.access.updateAccount(OWNER, { accountId: account.id, permissions: ["workspace.read"] });

    expect(redeem(host, createDialer(), token)).toMatchObject({
      kind: "rejected",
      reason: "invalid_invite",
    });
  });

  test("take access.manage to create, list and revoke", async () => {
    const host = await createHost();
    const { pairingToken } = createToken(host);
    const caller: AccessCallerContext = { accountId: "owner", permissions: ["workspace.read"] };

    for (const attempt of [
      () => host.pairings.createToken(caller, { permissions: [], expiresInMs: null }),
      () => host.pairings.listTokens(caller),
      () => host.pairings.revokeToken(caller, pairingToken.id),
    ]) {
      expect(attempt).toThrow("access.manage");
    }
  });

  test.each([0, -1, Number.NaN, Number.MAX_VALUE])("refuse an expiry of %s ms", async (ms) => {
    const host = await createHost();

    expect(() => createToken(host, { expiresInMs: ms })).toThrow("must be a positive number");
  });
});

describe("a hello with hostAuth", () => {
  test("is refused on an open host for an unknown key, which still gets in as a device", async () => {
    const host = await createHost();
    const stranger = createDialer();

    expect(await dial(host, stranger)).toMatchObject({
      kind: "rejected",
      reason: "credential_revoked",
    });
    expect(await dial(host, stranger, { asDevice: true })).toMatchObject({
      kind: "admitted",
      admission: { accountId: "owner", authMethod: "unprotected" },
    });
  });

  test("is refused over an admitted socket too, unless the host is paired", async () => {
    const host = await createHost();
    const dialer = createDialer();

    const answer = await host.access.resolveHello({
      hello: {
        type: "hello",
        clientId: "cid_host",
        clientType: "cli",
        protocolVersion: 1,
        hostAuth: { nonce: DIALER_NONCE },
      },
      admittedOnOpen: host.access.admitOnOpen({ localIpc: true }),
    });

    expect(answer).toMatchObject({ kind: "rejected", reason: "invalid_credential" });
    expect(await dial(host, dialer)).toMatchObject({ kind: "rejected" });
  });

  test("pairs with a token and records the label the host gives", async () => {
    const host = await createHost();
    const dialer = createDialer();
    const { token } = createToken(host);

    const admitted = await dial(host, dialer, { token, label: "Laptop" });

    const pairing = host.pairings.byServerId(dialer.serverId)!;
    expect(pairing.label).toBe("Laptop");
    expect(admitted).toMatchObject({
      kind: "admitted",
      admission: { accountId: pairing.accountId, accountLabel: "Laptop", permissions: [] },
    });
    // The token is spent, and the host is known by its key from now on.
    expect(await dial(host, dialer, { token })).toMatchObject({ kind: "admitted" });
    expect(await dial(host, dialer)).toMatchObject({ kind: "admitted" });
  });

  test("with a person's invite is told so, and the invite still works", async () => {
    const host = await createHost();
    const { invitation, token } = host.access.createInvitation(OWNER, {
      targetKind: "new_account",
      targetLabel: "Sam",
      targetPermissions: ["workspace.read"],
    });

    expect(await dial(host, createDialer(), { token })).toMatchObject({
      kind: "rejected",
      reason: "wrong_invite_kind",
    });
    expect(host.access.listInvitations(OWNER)).toEqual([invitation]);
  });

  test("gets this host's signature, and its own counts only for the same exchange", async () => {
    const { access } = await createHost();
    const { access: impostor } = await createHost();
    const dialer = createDialer();
    const ask = (service: AccessService) =>
      service.createChallenge({ nonce: DIALER_NONCE, publicKeyB64: dialer.key.publicKeyB64 });
    const transcriptOf = (challenge: ReturnType<typeof ask>, role: "listener" | "dialer") =>
      buildHostAuthTranscript({
        role,
        serverId: SERVER_ID,
        listenerX25519KeyB64: challenge.daemonPublicKeyB64,
        listenerSigningKeyB64: challenge.hostAuth!.listenerSigningKeyB64,
        dialerSigningKeyB64: dialer.key.publicKeyB64,
        dialerNonce: DIALER_NONCE,
        listenerNonce: challenge.nonce,
      });
    const answerTo = (challenge: ReturnType<typeof ask>, role: "listener" | "dialer" = "dialer") =>
      Buffer.from(ed25519.sign(transcriptOf(challenge, role), dialer.key.privateKeyBytes)).toString(
        "base64",
      );
    const accepts = (challenge: ReturnType<typeof ask>, signatureB64: string) =>
      access.verifyChallengeProof({
        challenge,
        publicKeyB64: dialer.key.publicKeyB64,
        signatureB64,
      });

    const challenge = ask(access);
    const { listenerSigningKeyB64, listenerSignatureB64 } = challenge.hostAuth!;
    expect(listenerSigningKeyB64).toBe(access.hostPairings.signingKey.publicKeyB64);
    expect(
      ed25519.verify(
        Buffer.from(listenerSignatureB64, "base64"),
        transcriptOf(challenge, "listener"),
        Buffer.from(listenerSigningKeyB64, "base64"),
      ),
    ).toBe(true);
    expect(accepts(challenge, answerTo(challenge))).toBe(true);

    // An impostor passes on this host's nonce and hands over the signature it gets back.
    const forwarded = { ...ask(impostor), nonce: challenge.nonce };
    expect(accepts(challenge, answerTo(forwarded))).toBe(false);
    // A proof from an earlier connection.
    expect(accepts(ask(access), answerTo(challenge))).toBe(false);
    expect(accepts(challenge, answerTo(challenge, "listener"))).toBe(false);
  });
});
