import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/messages";
import { hashDaemonPasswordAsync } from "../auth.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { OWNER_PERMISSIONS } from "../authorization/index.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import {
  AccessError,
  AccessService,
  accessSchema,
  avatarFilePath,
  buildDeviceAuthTranscript,
  isValidEd25519PublicKeyB64,
} from "./index.js";

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]);

function makeDeviceKeyPair() {
  const { secretKey, publicKey } = ed25519.keygen();
  return {
    secretKey,
    publicKeyB64: Buffer.from(publicKey).toString("base64"),
  };
}

function signChallenge(input: {
  secretKey: Uint8Array;
  serverId: string;
  daemonPublicKeyB64: string;
  nonce: string;
}): string {
  const transcript = buildDeviceAuthTranscript({
    serverId: input.serverId,
    daemonPublicKeyB64: input.daemonPublicKeyB64,
    nonce: input.nonce,
  });
  return Buffer.from(ed25519.sign(transcript, input.secretKey)).toString("base64");
}

function makeWebp(width: number, height: number): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8 ", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  buf.writeUInt16LE(width & 0x3fff, 26);
  buf.writeUInt16LE(height & 0x3fff, 28);
  return buf;
}

describe("AccessService", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  async function createHarness(options?: {
    serverId?: string;
    daemonPublicKeyB64?: string;
    password?: string;
    now?: () => Date;
  }) {
    const dir = await mkdtemp(path.join(os.tmpdir(), "paseo-access-test-"));
    const database: DaemonDatabase = openDaemonDatabase({
      path: path.join(dir, "paseo.db"),
      modules: [accessSchema],
      logger: pino({ level: "silent" }),
    });
    const passwordStore = new DaemonPasswordStore({
      initialHash: options?.password ? await hashDaemonPasswordAsync(options.password) : undefined,
    });
    const serverId = options?.serverId ?? `srv_${randomBytes(6).toString("hex")}`;
    const daemonPublicKeyB64 = options?.daemonPublicKeyB64 ?? makeDeviceKeyPair().publicKeyB64;
    const service = new AccessService({
      database,
      paseoHome: dir,
      serverId,
      daemonPublicKeyB64,
      passwordStore,
      now: options?.now,
    });
    cleanups.push(async () => {
      database.close();
      await rm(dir, { recursive: true, force: true });
    });
    return { dir, database, passwordStore, serverId, daemonPublicKeyB64, service };
  }

  test("runs two independent AccessService instances side-by-side without shared state", async () => {
    const a = await createHarness({ serverId: "srv-a" });
    const b = await createHarness({ serverId: "srv-b" });

    const alice = makeDeviceKeyPair();
    a.service.setPolicy(
      { accountId: "owner", permissions: OWNER_PERMISSIONS },
      { mode: "protected", relayRequiresAuth: true },
    );
    const { token } = a.service.createInvitation(
      { accountId: "owner", permissions: OWNER_PERMISSIONS },
      {
        targetKind: "new_account",
        targetLabel: "Alice",
        targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
      },
    );

    const redeemedA = await a.service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-a",
        clientType: "mobile",
        capabilities: { device_auth: true },
        invite: token,
        device: { alg: "ed25519", publicKeyB64: alice.publicKeyB64, label: "Alice Phone" },
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: alice.publicKeyB64,
        label: "Alice Phone",
        clientType: "mobile",
      },
    });
    expect(redeemedA.kind).toBe("admitted");

    // Instance B remains open and knows nothing about A's accounts, policy, or invites.
    expect(b.service.getPolicy().mode).toBe("open");
    expect(
      b.service.listAccounts({ accountId: "owner", permissions: OWNER_PERMISSIONS }).accounts,
    ).toHaveLength(1);
    const rejectedB = await b.service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-b",
        clientType: "mobile",
        capabilities: { device_auth: true },
        invite: token,
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: alice.publicKeyB64,
        label: "Alice Phone",
        clientType: "mobile",
      },
    });
    expect(rejectedB).toEqual({
      kind: "rejected",
      reason: "invalid_invite",
      message: expect.any(String),
    });
  });

  test("seeds built-in owner account with live OWNER_PERMISSIONS and blocks revoking owner or changing owner permissions", async () => {
    const { service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };

    expect(service.getStatus("owner").currentAccount).toMatchObject({
      id: "owner",
      kind: "owner",
      label: "Owner",
      avatarRevision: null,
      permissions: OWNER_PERMISSIONS,
    });

    await expect(service.revokeAccount(ownerCaller, "owner")).rejects.toMatchObject({
      name: "AccessError",
      code: "cannot_revoke_owner",
    });

    expect(() =>
      service.updateAccount(ownerCaller, { accountId: "owner", permissions: ["daemon.read"] }),
    ).toThrow(AccessError);

    const renamed = service.updateAccount(ownerCaller, { accountId: "owner", label: "Mo" });
    expect(renamed.account.label).toBe("Mo");
  });

  test("verifies Ed25519 transcript proofs and rejects MitM, wrong keys, non-canonical base64, and tampered nonces", async () => {
    const { service, serverId, daemonPublicKeyB64 } = await createHarness();
    const device = makeDeviceKeyPair();
    const attacker = makeDeviceKeyPair();
    const challenge = service.createChallenge();

    expect(isValidEd25519PublicKeyB64(device.publicKeyB64)).toBe(true);
    expect(isValidEd25519PublicKeyB64(` ${device.publicKeyB64}`)).toBe(false);
    expect(isValidEd25519PublicKeyB64(Buffer.alloc(32).toString("base64url"))).toBe(false);

    const validSig = signChallenge({
      secretKey: device.secretKey,
      serverId,
      daemonPublicKeyB64,
      nonce: challenge.nonce,
    });
    expect(
      service.verifyChallengeProof({
        challenge,
        publicKeyB64: device.publicKeyB64,
        signatureB64: validSig,
      }),
    ).toBe(true);

    // Wrong signing key
    expect(
      service.verifyChallengeProof({
        challenge,
        publicKeyB64: attacker.publicKeyB64,
        signatureB64: validSig,
      }),
    ).toBe(false);

    // MitM daemonPublicKeyB64 mismatch
    expect(
      service.verifyChallengeProof({
        challenge,
        publicKeyB64: device.publicKeyB64,
        signatureB64: signChallenge({
          secretKey: device.secretKey,
          serverId,
          daemonPublicKeyB64: attacker.publicKeyB64,
          nonce: challenge.nonce,
        }),
      }),
    ).toBe(false);

    // Tampered serverId
    expect(
      service.verifyChallengeProof({
        challenge,
        publicKeyB64: device.publicKeyB64,
        signatureB64: signChallenge({
          secretKey: device.secretKey,
          serverId: "other-server",
          daemonPublicKeyB64,
          nonce: challenge.nonce,
        }),
      }),
    ).toBe(false);

    // Replayed signature with a new nonce
    const freshChallenge = service.createChallenge();
    expect(freshChallenge.nonce).not.toBe(challenge.nonce);
    expect(
      service.verifyChallengeProof({
        challenge: freshChallenge,
        publicKeyB64: device.publicKeyB64,
        signatureB64: validSig,
      }),
    ).toBe(false);
  });

  test("enforces single-use atomic invitation redemption, expiry, permission ceiling, and rollback on key conflict", async () => {
    let currentTime = new Date("2026-12-18T10:00:00.000Z");
    const { service } = await createHarness({ now: () => currentTime });
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };

    // Permission ceiling check for restricted manager
    expect(() =>
      service.createInvitation(
        {
          accountId: "acc_mgr",
          permissions: ["access.manage", "daemon.read"],
        },
        {
          targetKind: "new_account",
          targetLabel: "Escalated",
          targetPermissions: ["daemon.manage"],
        },
      ),
    ).toThrow(AccessError);

    const { invitation, token } = service.createInvitation(ownerCaller, {
      targetKind: "new_account",
      targetLabel: "Bob",
      targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
      expiresInMs: 60_000,
    });
    expect(service.listInvitations(ownerCaller)).toHaveLength(1);
    expect(invitation.targetLabel).toBe("Bob");

    // Redeem with device 1 succeeds once
    const bob1 = makeDeviceKeyPair();
    const first = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-bob1",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: token,
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: bob1.publicKeyB64,
        label: "Bob Laptop",
        clientType: "browser",
      },
    });
    expect(first.kind).toBe("admitted");
    if (first.kind !== "admitted") return;
    expect(first.admission.accountLabel).toBe("Bob");
    expect(first.admission.permissions).toEqual(ACCESS_PERMISSION_PRESETS.collaborator);
    expect(service.listInvitations(ownerCaller)).toHaveLength(0);

    // Replay same invite fails
    const bob2 = makeDeviceKeyPair();
    const replay = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-bob2",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: token,
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: bob2.publicKeyB64,
        label: "Replay",
        clientType: "browser",
      },
    });
    expect(replay).toMatchObject({ kind: "rejected", reason: "invalid_invite" });

    // Expired invite fails cleanly
    const { token: expToken } = service.createInvitation(ownerCaller, {
      targetKind: "new_account",
      targetLabel: "Expired",
      targetPermissions: ["daemon.read"],
      expiresInMs: 5_000,
    });
    currentTime = new Date(currentTime.getTime() + 5_001);
    const expiredResult = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-exp",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: expToken,
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: bob2.publicKeyB64,
        label: "Too Late",
        clientType: "browser",
      },
    });
    expect(expiredResult).toMatchObject({ kind: "rejected", reason: "invite_expired" });

    // Trying to redeem a valid invite with a device already enrolled to another account rolls back cleanly
    const { token: aliceInviteToken } = service.createInvitation(ownerCaller, {
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: ["daemon.read"],
      expiresInMs: 60_000,
    });
    const conflictResult = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-conflict",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: aliceInviteToken,
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: bob1.publicKeyB64,
        label: "Duplicate Key",
        clientType: "browser",
      },
    });
    expect(conflictResult).toMatchObject({ kind: "rejected", reason: "invalid_credential" });
    // Invite remained unconsumed after rollback and still works for bob2
    expect(service.listInvitations(ownerCaller)).toHaveLength(1);
    const afterRollback = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-alice",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: aliceInviteToken,
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: bob2.publicKeyB64,
        label: "Alice Phone",
        clientType: "browser",
      },
    });
    expect(afterRollback.kind).toBe("admitted");
  });

  test("enforces admission matrix: no silent open enrollment, protected promotion enrolls caller, password fallback enrolls proven key", async () => {
    const ownerDevice = makeDeviceKeyPair();
    const { service } = await createHarness();
    const events: string[] = [];
    service.subscribe((event) => events.push(event.kind));

    // Open mode with proven device does NOT persist credential in DB
    const openProven = {
      alg: "ed25519" as const,
      publicKeyB64: ownerDevice.publicKeyB64,
      label: "Owner Mac",
      clientType: "browser",
    };
    const openRes = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-open",
        clientType: "browser",
        capabilities: { device_auth: true },
      },
      provenDevice: openProven,
    });
    expect(openRes.kind).toBe("admitted");
    if (openRes.kind === "admitted") {
      expect(openRes.admission.authMethod).toBe("unprotected");
      expect(openRes.admission.credentialId).toBeNull();
    }
    const beforeProtected = service.listAccounts({
      accountId: "owner",
      permissions: OWNER_PERMISSIONS,
    });
    expect(beforeProtected.accounts[0]?.credentials).toEqual([]);

    // Enabling protected mode atomically enrolls the proven caller device and emits policy_changed
    const policyRes = service.setPolicy(
      { accountId: "owner", permissions: OWNER_PERMISSIONS, provenDevice: openProven },
      { mode: "protected" },
    );
    expect(policyRes.enrolledCredential?.publicKeyB64).toBe(ownerDevice.publicKeyB64);
    expect(events).toContain("policy_changed");

    // Same device is now recognized as owner in protected mode
    const repeatOwner = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-owner",
        clientType: "browser",
        capabilities: { device_auth: true },
      },
      provenDevice: openProven,
    });
    expect(repeatOwner).toMatchObject({
      kind: "admitted",
      admission: {
        accountId: "owner",
        authMethod: "device_key",
        credentialId: policyRes.enrolledCredential?.id,
      },
    });

    // Unrecognized device is rejected with auth_required when no password is set
    const stranger = makeDeviceKeyPair();
    const strangerRejected = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-stranger",
        clientType: "mobile",
        capabilities: { device_auth: true },
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: stranger.publicKeyB64,
        label: "Stranger",
        clientType: "mobile",
      },
    });
    expect(strangerRejected).toMatchObject({ kind: "rejected", reason: "auth_required" });

    // Password-enabled daemon enrolls proven device on password fallback
    const pwHarness = await createHarness({ password: "secret-pass" });
    pwHarness.service.setPolicy(
      { accountId: "owner", permissions: OWNER_PERMISSIONS },
      { mode: "protected" },
    );
    const pwDevice = makeDeviceKeyPair();
    const needPw = await pwHarness.service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-needpw",
        clientType: "mobile",
        capabilities: { device_auth: true },
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: pwDevice.publicKeyB64,
        label: "Owner iPhone",
        clientType: "mobile",
      },
    });
    expect(needPw).toMatchObject({ kind: "rejected", reason: "password_required" });

    const pwLogin = await pwHarness.service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-pwlogin",
        clientType: "mobile",
        capabilities: { device_auth: true },
        auth: { kind: "password", password: "secret-pass" },
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: pwDevice.publicKeyB64,
        label: "Owner iPhone",
        clientType: "mobile",
      },
    });
    expect(pwLogin.kind).toBe("admitted");
    if (pwLogin.kind === "admitted") {
      expect(pwLogin.admission.credentialId).toBeTruthy();
      expect(pwLogin.admission.authMethod).toBe("password");
    }

    // Subsequent connection with same device no longer needs password
    const followup = await pwHarness.service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-followup",
        clientType: "mobile",
        capabilities: { device_auth: true },
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: pwDevice.publicKeyB64,
        label: "Owner iPhone",
        clientType: "mobile",
      },
    });
    expect(followup).toMatchObject({
      kind: "admitted",
      admission: { accountId: "owner", authMethod: "device_key" },
    });
  });

  test("manages account avatars on disk, rejects unsafe inputs, and enforces self vs access.manage", async () => {
    const { dir, service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const { token } = service.createInvitation(ownerCaller, {
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
    });
    const aliceKey = makeDeviceKeyPair();
    const admitted = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-alice-admit",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: token,
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: aliceKey.publicKeyB64,
        label: "Alice",
        clientType: "browser",
      },
    });
    if (admitted.kind !== "admitted") throw new Error("expected admitted");
    const aliceId = admitted.admission.accountId!;
    const aliceCaller = { accountId: aliceId, permissions: admitted.admission.permissions };

    // Non-access.manage caller receives redacted directory without credentials or invitations
    const redacted = service.listAccounts(aliceCaller);
    expect(redacted.invitations).toBeUndefined();
    expect(redacted.accounts).toHaveLength(2);
    expect(redacted.accounts[1]).toEqual({
      id: aliceId,
      kind: "user",
      label: "Alice",
      avatarRevision: null,
    });

    // Reject SVG, non-square, and > 512 KB avatars
    await expect(
      service.setAccountAvatar(aliceCaller, {
        source: { type: "upload", data: Buffer.from("<svg></svg>").toString("base64") },
      }),
    ).rejects.toMatchObject({ code: "invalid_avatar" });

    await expect(
      service.setAccountAvatar(aliceCaller, {
        source: { type: "upload", data: makeWebp(128, 64).toString("base64") },
      }),
    ).rejects.toMatchObject({ code: "invalid_avatar" });

    await expect(
      service.setAccountAvatar(aliceCaller, {
        source: { type: "upload", data: Buffer.alloc(512 * 1024 + 1).toString("base64") },
      }),
    ).rejects.toMatchObject({ code: "invalid_avatar" });

    // Collaborator can update own label and own avatar, but not owner's
    const selfLabel = service.updateAccount(aliceCaller, { label: "Alice M." });
    expect(selfLabel.account.label).toBe("Alice M.");

    expect(() =>
      service.updateAccount(aliceCaller, { accountId: "owner", label: "Hijack" }),
    ).toThrow(AccessError);
    await expect(
      service.setAccountAvatar(aliceCaller, {
        accountId: "owner",
        source: { type: "upload", data: PNG_1X1.toString("base64") },
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });

    const uploaded = await service.setAccountAvatar(aliceCaller, {
      source: { type: "upload", data: PNG_1X1.toString("base64") },
    });
    expect(uploaded.avatarRevision).toMatch(/^custom:[0-9a-f]{64}$/);
    const fetched = await service.getAccountAvatar(aliceId);
    expect(fetched.avatar).toEqual({
      data: PNG_1X1.toString("base64"),
      mimeType: "image/png",
    });

    // Reset to default removes disk file
    const reset = await service.setAccountAvatar(aliceCaller, { source: { type: "default" } });
    expect(reset.avatarRevision).toBeNull();
    await expect(stat(avatarFilePath(dir, aliceId))).rejects.toThrow();

    // Upload again, then revoke account removes avatar file and blocks auth
    await service.setAccountAvatar(aliceCaller, {
      source: { type: "upload", data: PNG_1X1.toString("base64") },
    });
    const rev = await service.revokeAccount(ownerCaller, aliceId);
    expect(rev).toEqual({ accountId: aliceId, revoked: true });
    await expect(stat(avatarFilePath(dir, aliceId))).rejects.toThrow();

    const afterRevoke = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-alice-after",
        clientType: "browser",
        capabilities: { device_auth: true },
      },
      provenDevice: {
        alg: "ed25519",
        publicKeyB64: aliceKey.publicKeyB64,
        label: "Alice",
        clientType: "browser",
      },
    });
    expect(afterRevoke).toMatchObject({ kind: "rejected", reason: "account_revoked" });
  });
});
