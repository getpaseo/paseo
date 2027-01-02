import { createHash, randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, readdir, rm, stat } from "node:fs/promises";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import path from "node:path";
import { ed25519 } from "@noble/curves/ed25519.js";
import pino from "pino";
import { generateDeviceKeypair } from "@getpaseo/client/node";
import { afterEach, describe, expect, test } from "vitest";
import { ACCESS_PERMISSION_PRESETS } from "@getpaseo/protocol/messages";
import { hashDaemonPasswordAsync } from "../auth.js";
import { DaemonPasswordStore } from "../auth/daemon-password-store.js";
import { OWNER_PERMISSIONS, type DaemonPermission } from "../authorization/index.js";
import { gate } from "../test-utils/gate.js";
import {
  DatabaseSchemaTooNewError,
  openDaemonDatabase,
  type DaemonDatabase,
  type WriteSql,
} from "../database/index.js";
import {
  AccessService,
  type AccessChangeEvent,
  type AccessDeviceProof,
  type ProvenDeviceIdentity,
  accessSchema,
  buildDeviceAuthTranscript,
  isValidEd25519PublicKeyB64,
} from "./index.js";
import { avatarFilePath } from "./internal/avatars.js";
import { AccessError } from "./internal/errors.js";

const PNG_1X1 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00,
]);

/** The owner on the daemon's own machine. */
const LOCAL_OWNER = {
  accountId: "owner",
  permissions: OWNER_PERMISSIONS,
  transport: "local_ipc" as const,
};

function thrown(fn: () => unknown): unknown {
  try {
    fn();
  } catch (error) {
    return error;
  }
  return undefined;
}

function makeDeviceKeyPair() {
  const { secretKey, publicKey } = ed25519.keygen();
  return {
    secretKey,
    publicKeyB64: Buffer.from(publicKey).toString("base64"),
  };
}

/** A proof for a challenge issued before any password change. */
function proofOf(device: ProvenDeviceIdentity): AccessDeviceProof {
  return { device };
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
    passwordFromEnv?: boolean;
    passwordStore?: DaemonPasswordStore;
    now?: () => Date;
  }) {
    const dir = await createTempDir("paseo-access-test-", { cleanup: "manual" });
    const realDatabase: DaemonDatabase = openDaemonDatabase({
      path: path.join(dir, "paseo.db"),
      modules: [accessSchema],
      logger: pino({ level: "silent" }),
    });
    // Wraps the real database so a test can make commits fail on demand.
    const writes = { fail: false };
    const database: DaemonDatabase = {
      read: (fn) => realDatabase.read(fn),
      write: (fn) => {
        if (writes.fail) {
          throw new Error("injected write failure");
        }
        return realDatabase.write(fn);
      },
      close: () => realDatabase.close(),
    };
    const passwordStore =
      options?.passwordStore ??
      new DaemonPasswordStore({
        initialHash: options?.password
          ? await hashDaemonPasswordAsync(options.password)
          : undefined,
        managedByEnv: options?.passwordFromEnv,
      });
    const serverId = options?.serverId ?? `srv_${randomBytes(6).toString("hex")}`;
    const daemonPublicKeyB64 = options?.daemonPublicKeyB64 ?? makeDeviceKeyPair().publicKeyB64;
    const service = new AccessService({
      database,
      paseoHome: dir,
      serverId,
      daemonPublicKeyB64,
      hostSigningKey: generateDeviceKeypair(),
      passwordStore,
      now: options?.now,
    });
    cleanups.push(async () => {
      realDatabase.close();
      await removeTempDir(dir);
    });
    return { dir, database, writes, passwordStore, serverId, daemonPublicKeyB64, service };
  }

  /** Holds each password check until the test lets it through. */
  class HeldPasswordStore extends DaemonPasswordStore {
    readonly check = gate();

    override async verify(candidate: string) {
      await this.check.pass();
      return super.verify(candidate);
    }
  }

  function sayHello(
    service: AccessService,
    device: ProvenDeviceIdentity,
    extra?: { invite?: string; password?: string },
  ) {
    return service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-device",
        clientType: "browser",
        capabilities: { device_auth: true },
        ...(extra?.invite ? { invite: extra.invite } : {}),
        ...(extra?.password ? { auth: { kind: "password", password: extra.password } } : {}),
      },
      proof: proofOf(device),
    });
  }

  async function admitNewAccount(
    service: AccessService,
    label: string,
    permissions: readonly DaemonPermission[],
  ) {
    const { token } = service.createInvitation(
      { accountId: "owner", permissions: OWNER_PERMISSIONS },
      { targetKind: "new_account", targetLabel: label, targetPermissions: permissions },
    );
    const key = makeDeviceKeyPair();
    const provenDevice = {
      alg: "ed25519" as const,
      publicKeyB64: key.publicKeyB64,
      label,
      clientType: "browser",
    };
    const resolution = await sayHello(service, provenDevice, { invite: token });
    if (resolution.kind !== "admitted") {
      throw new Error(`expected ${label} to be admitted, got ${resolution.kind}`);
    }
    const { admission } = resolution;
    return {
      accountId: admission.accountId!,
      credentialId: admission.credentialId!,
      provenDevice,
      caller: {
        accountId: admission.accountId!,
        permissions: admission.permissions,
        provenDevice,
      },
    };
  }

  async function listAvatarFiles(dir: string): Promise<string[]> {
    return readdir(path.join(dir, "accounts", "avatars")).catch(() => []);
  }

  const NOW = "2027-01-01T00:00:00.000Z";
  const EARLIER = "2026-12-31T23:59:59.999Z";
  const LATER = "2027-01-01T00:00:00.001Z";

  /** A protected host at a fixed time, so a device without a saved sign-in is turned away. */
  async function createExpiryHarness(options?: { password?: string }) {
    const harness = await createHarness({ ...options, now: () => new Date(NOW) });
    harness.service.setPolicy(LOCAL_OWNER, { mode: "protected" });
    return harness;
  }

  // Nothing writes an expiry yet, so tests plant one in the column a later daemon fills.
  function setExpiry(database: DaemonDatabase, credentialId: string, expiresAt: string | null) {
    database.write((sql) =>
      sql.run("UPDATE device_credentials SET expires_at = ? WHERE id = ?", expiresAt, credentialId),
    );
  }

  function storedCredential(database: DaemonDatabase, publicKeyB64: string) {
    return database.read((sql) =>
      sql.get<{ expires_at: string | null; last_used_at: string }>(
        "SELECT expires_at, last_used_at FROM device_credentials WHERE public_key_b64 = ?",
        publicKeyB64,
      ),
    );
  }

  function credentialSummaryByKey(service: AccessService, publicKeyB64: string) {
    for (const account of service.listAccounts(LOCAL_OWNER).accounts) {
      const credential = account.credentials.find((entry) => entry.publicKeyB64 === publicKeyB64);
      if (credential) {
        return { label: credential.label, clientType: credential.clientType };
      }
    }
    return null;
  }

  test("heals stored device label and clientType on reconnect and emits accounts_changed", async () => {
    const { service } = await createHarness();
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));
    service.setPolicy(LOCAL_OWNER, { mode: "protected" });
    const { token } = service.createInvitation(LOCAL_OWNER, {
      targetKind: "new_account",
      targetLabel: "Mo",
      targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
    });
    const key = makeDeviceKeyPair();
    const initialChallenge = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-gpui",
        clientType: "mobile",
        capabilities: { device_auth: true },
        invite: token,
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
        },
      },
    });
    expect(initialChallenge.kind).toBe("challenge");
    if (initialChallenge.kind !== "challenge") return;

    const initialAdmission = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-gpui",
        clientType: "mobile",
        capabilities: { device_auth: true },
        invite: token,
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
        },
      },
      proof: initialChallenge.proof,
    });
    expect(initialAdmission.kind).toBe("admitted");

    expect(credentialSummaryByKey(service, key.publicKeyB64)).toEqual({
      label: "mobile",
      clientType: "mobile",
    });
    events.length = 0;

    const reconnectChallenge = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-gpui",
        clientType: "browser",
        capabilities: { device_auth: true },
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
          label: "MacBook-Pro",
        },
      },
    });
    expect(reconnectChallenge.kind).toBe("challenge");
    if (reconnectChallenge.kind !== "challenge") return;

    const reconnect = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-gpui",
        clientType: "browser",
        capabilities: { device_auth: true },
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
          label: "MacBook-Pro",
        },
      },
      proof: reconnectChallenge.proof,
    });
    expect(reconnect.kind).toBe("admitted");

    expect(credentialSummaryByKey(service, key.publicKeyB64)).toEqual({
      label: "MacBook-Pro",
      clientType: "browser",
    });
    expect(events).toEqual([{ kind: "accounts_changed" }]);
  });

  test("preserves existing device label on reconnect and policy change when device.label is omitted or blank", async () => {
    const { service } = await createHarness();
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));
    service.setPolicy(LOCAL_OWNER, { mode: "protected" });
    const { token } = service.createInvitation(LOCAL_OWNER, {
      targetKind: "existing_account",
      targetAccountId: "owner",
    });
    const key = makeDeviceKeyPair();
    const enrollChallenge = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-desktop",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: token,
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
          label: "MacBook-Pro",
        },
      },
    });
    expect(enrollChallenge.kind).toBe("challenge");
    if (enrollChallenge.kind !== "challenge") return;

    const enrolled = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-desktop",
        clientType: "browser",
        capabilities: { device_auth: true },
        invite: token,
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
          label: "MacBook-Pro",
        },
      },
      proof: enrollChallenge.proof,
    });
    expect(enrolled.kind).toBe("admitted");
    events.length = 0;

    for (const label of [undefined, "   "]) {
      const challenge = await service.resolveHello({
        hello: {
          type: "hello",
          protocolVersion: 1,
          clientId: "cid-desktop",
          clientType: "browser",
          capabilities: { device_auth: true },
          device: {
            alg: "ed25519",
            publicKeyB64: key.publicKeyB64,
            ...(label !== undefined ? { label } : {}),
          },
        },
      });
      expect(challenge.kind).toBe("challenge");
      if (challenge.kind !== "challenge") return;

      const reconnect = await service.resolveHello({
        hello: {
          type: "hello",
          protocolVersion: 1,
          clientId: "cid-desktop",
          clientType: "browser",
          capabilities: { device_auth: true },
          device: {
            alg: "ed25519",
            publicKeyB64: key.publicKeyB64,
            ...(label !== undefined ? { label } : {}),
          },
        },
        proof: challenge.proof,
      });
      expect(reconnect.kind).toBe("admitted");
    }

    expect(credentialSummaryByKey(service, key.publicKeyB64)).toEqual({
      label: "MacBook-Pro",
      clientType: "browser",
    });
    expect(events).toEqual([]);

    const typeChangeChallenge = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-desktop",
        clientType: "cli",
        capabilities: { device_auth: true },
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
          label: "   ",
        },
      },
    });
    expect(typeChangeChallenge.kind).toBe("challenge");
    if (typeChangeChallenge.kind !== "challenge") return;

    const clientTypeChange = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-desktop",
        clientType: "cli",
        capabilities: { device_auth: true },
        device: {
          alg: "ed25519",
          publicKeyB64: key.publicKeyB64,
          label: "   ",
        },
      },
      proof: typeChangeChallenge.proof,
    });
    expect(clientTypeChange.kind).toBe("admitted");
    expect(credentialSummaryByKey(service, key.publicKeyB64)).toEqual({
      label: "MacBook-Pro",
      clientType: "cli",
    });
    expect(events).toEqual([{ kind: "accounts_changed" }]);

    // Policy changes that keep the caller signed in must not clobber the stored label either.
    service.setPolicy(
      {
        accountId: "owner",
        permissions: OWNER_PERMISSIONS,
        credentialId:
          clientTypeChange.kind === "admitted"
            ? clientTypeChange.admission.credentialId
            : undefined,
        provenDevice: typeChangeChallenge.proof.device,
      },
      { mode: "protected", relayRequiresAuth: true },
    );
    expect(credentialSummaryByKey(service, key.publicKeyB64)).toEqual({
      label: "MacBook-Pro",
      clientType: "cli",
    });
  });

  test("runs two independent AccessService instances side-by-side without shared state", async () => {
    const a = await createHarness({ serverId: "srv-a" });
    const b = await createHarness({ serverId: "srv-b" });

    const alice = makeDeviceKeyPair();
    a.service.setPolicy(
      { accountId: "owner", permissions: OWNER_PERMISSIONS, transport: "local_ipc" as const },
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: alice.publicKeyB64,
        label: "Alice Phone",
        clientType: "mobile",
      }),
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: alice.publicKeyB64,
        label: "Alice Phone",
        clientType: "mobile",
      }),
    });
    expect(rejectedB).toEqual({
      kind: "rejected",
      reason: "invalid_invite",
      message: expect.any(String),
      authMethod: "invite",
    });
  });

  test("seeds built-in owner account with live OWNER_PERMISSIONS and blocks revoking owner or changing owner permissions", async () => {
    const { service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };

    expect(service.getStatus("owner").currentAccount).toMatchObject({
      id: "owner",
      service: false,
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: bob1.publicKeyB64,
        label: "Bob Laptop",
        clientType: "browser",
      }),
    });
    expect(first.kind).toBe("admitted");
    if (first.kind !== "admitted") throw new Error("expected Bob to be admitted");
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: bob2.publicKeyB64,
        label: "Replay",
        clientType: "browser",
      }),
    });
    expect(replay).toMatchObject({ kind: "rejected", reason: "invite_used" });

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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: bob2.publicKeyB64,
        label: "Too Late",
        clientType: "browser",
      }),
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: bob1.publicKeyB64,
        label: "Duplicate Key",
        clientType: "browser",
      }),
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: bob2.publicKeyB64,
        label: "Alice Phone",
        clientType: "browser",
      }),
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
      proof: proofOf(openProven),
    });
    expect(openRes.kind).toBe("admitted");
    if (openRes.kind !== "admitted")
      throw new Error("expected the open-mode device to be admitted");
    expect(openRes.admission.authMethod).toBe("unprotected");
    expect(openRes.admission.credentialId).toBeNull();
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
      proof: proofOf(openProven),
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: stranger.publicKeyB64,
        label: "Stranger",
        clientType: "mobile",
      }),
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: pwDevice.publicKeyB64,
        label: "Owner iPhone",
        clientType: "mobile",
      }),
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: pwDevice.publicKeyB64,
        label: "Owner iPhone",
        clientType: "mobile",
      }),
    });
    expect(pwLogin.kind).toBe("admitted");
    if (pwLogin.kind !== "admitted") throw new Error("expected the password login to be admitted");
    expect(pwLogin.admission.credentialId).toMatch(/^cred_/);
    expect(pwLogin.admission.authMethod).toBe("password");

    // Subsequent connection with same device no longer needs password
    const followup = await pwHarness.service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-followup",
        clientType: "mobile",
        capabilities: { device_auth: true },
      },
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: pwDevice.publicKeyB64,
        label: "Owner iPhone",
        clientType: "mobile",
      }),
    });
    expect(followup).toMatchObject({
      kind: "admitted",
      admission: { accountId: "owner", authMethod: "device_key" },
    });
  });

  test("reports the credential that a password sign-in replaces, so its sessions close", async () => {
    const passwordStore = new HeldPasswordStore({
      initialHash: await hashDaemonPasswordAsync("secret-pass"),
    });
    const { service } = await createHarness({ passwordStore });
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const { token } = service.createInvitation(ownerCaller, {
      targetKind: "new_account",
      targetLabel: "demo",
      targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
    });
    const provenDevice = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Browser",
      clientType: "browser",
    };
    const events: unknown[] = [];
    service.subscribe((event) => events.push(event));
    const hello = {
      type: "hello" as const,
      protocolVersion: 1,
      clientType: "browser" as const,
      capabilities: { device_auth: true },
    };

    // The same key redeems an invitation while its password is still being checked.
    const passwordSignIn = service.resolveHello({
      hello: {
        ...hello,
        clientId: "cid-password",
        auth: { kind: "password", password: "secret-pass" },
      },
      proof: proofOf(provenDevice),
    });
    await passwordStore.check.entered;
    const invited = await service.resolveHello({
      hello: { ...hello, clientId: "cid-invite", invite: token },
      proof: proofOf(provenDevice),
    });
    passwordStore.check.release();
    const signedIn = await passwordSignIn;

    if (invited.kind !== "admitted" || signedIn.kind !== "admitted") {
      throw new Error("expected both sign-ins to be admitted");
    }
    expect(signedIn.admission.accountId).toBe("owner");
    expect(events).toContainEqual({
      kind: "credential_revoked",
      credentialId: invited.admission.credentialId,
      accountId: invited.admission.accountId,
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
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: aliceKey.publicKeyB64,
        label: "Alice",
        clientType: "browser",
      }),
    });
    if (admitted.kind !== "admitted") throw new Error("expected admitted");
    const aliceId = admitted.admission.accountId!;
    const aliceCaller = { accountId: aliceId, permissions: admitted.admission.permissions };

    // Non-access.manage caller receives a redacted directory: no invitations, no permissions, and
    // devices only on its own account
    const redacted = service.listAccounts(aliceCaller);
    expect(redacted.invitations).toBeUndefined();
    expect(redacted.accounts).toHaveLength(2);
    expect(redacted.accounts[0]).toEqual({
      id: "owner",
      service: false,
      label: "Owner",
      avatarRevision: null,
    });
    expect(redacted.accounts[1]).toEqual({
      id: aliceId,
      service: false,
      label: "Alice",
      avatarRevision: null,
      credentials: [expect.objectContaining({ accountId: aliceId, label: "Alice" })],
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
    expect(await listAvatarFiles(dir)).toEqual([]);

    // Upload again, then revoke account removes avatar file and ends the device's sign-in
    await service.setAccountAvatar(aliceCaller, {
      source: { type: "upload", data: PNG_1X1.toString("base64") },
    });
    const rev = await service.revokeAccount(ownerCaller, aliceId);
    expect(rev).toEqual({ accountId: aliceId, revoked: true });
    expect(await listAvatarFiles(dir)).toEqual([]);
    await expect(service.getAccountAvatar(aliceId)).resolves.toMatchObject({ avatar: null });

    const afterRevoke = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-alice-after",
        clientType: "browser",
        capabilities: { device_auth: true },
      },
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: aliceKey.publicKeyB64,
        label: "Alice",
        clientType: "browser",
      }),
    });
    // The host asks nothing of a new device, so this one is let in as one.
    expect(afterRevoke).toMatchObject({
      kind: "admitted",
      admission: { accountId: "owner", credentialId: null, authMethod: "unprotected" },
    });
  });
  test("emits account_revoked as soon as the revocation commits, before avatar cleanup, and survives cleanup failure", async () => {
    const { dir, service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    await service.setAccountAvatar(alice.caller, {
      source: { type: "upload", data: PNG_1X1.toString("base64") },
    });

    const avatarFilesWhenRevoked: string[][] = [];
    service.subscribe((event) => {
      if (event.kind === "account_revoked") {
        avatarFilesWhenRevoked.push(readdirSync(path.join(dir, "accounts", "avatars")));
      }
    });
    await service.revokeAccount(ownerCaller, alice.accountId);
    expect(avatarFilesWhenRevoked).toHaveLength(1);
    expect(avatarFilesWhenRevoked[0]).toHaveLength(1);
    expect(await listAvatarFiles(dir)).toEqual([]);

    // A cleanup failure never blocks the revocation event that evicts live sockets.
    const bob = await admitNewAccount(service, "Bob", ACCESS_PERMISSION_PRESETS.collaborator);
    await service.setAccountAvatar(bob.caller, {
      source: { type: "upload", data: PNG_1X1.toString("base64") },
    });
    // A directory where the file belongs makes a non-recursive removal fail on every platform,
    // including for a privileged test runner.
    const bobAvatarPath = avatarFilePath(dir, bob.accountId);
    await rm(bobAvatarPath);
    await mkdir(bobAvatarPath);
    const kinds: string[] = [];
    service.subscribe((event) => kinds.push(event.kind));
    await expect(service.revokeAccount(ownerCaller, bob.accountId)).resolves.toEqual({
      accountId: bob.accountId,
      revoked: true,
    });
    expect(kinds).toContain("account_revoked");
    expect((await stat(bobAvatarPath)).isDirectory()).toBe(true);
  });

  test("refuses protected mode for a remote caller that has no device key or password to get back in", async () => {
    const open = await createHarness();
    const remoteOwner = { accountId: "owner", permissions: OWNER_PERMISSIONS };

    expect(thrown(() => open.service.setPolicy(remoteOwner, { mode: "protected" }))).toMatchObject({
      name: "AccessError",
      code: "permission_denied",
    });
    expect(open.service.isInviteMandatoryOn("direct")).toBe(false);

    // A proven device is enrolled atomically, so the caller can reconnect.
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Laptop",
      clientType: "browser",
    };
    open.service.setPolicy({ ...remoteOwner, provenDevice: device }, { mode: "protected" });
    expect(open.service.isInviteMandatoryOn("direct")).toBe(true);

    const local = await createHarness();
    local.service.setPolicy(
      { ...remoteOwner, transport: "local_ipc" as const },
      { mode: "protected" },
    );
    expect(local.service.isInviteMandatoryOn("direct")).toBe(true);

    const withPassword = await createHarness({ password: "secret-pass" });
    withPassword.service.setPolicy(remoteOwner, { mode: "protected" });
    expect(withPassword.service.isInviteMandatoryOn("direct")).toBe(true);
  });

  test("a passwordless remote caller that requires invites over the relay keeps a way back in", async () => {
    const remoteOwner = {
      accountId: "owner",
      permissions: OWNER_PERMISSIONS,
      transport: "relay" as const,
    };
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Laptop",
      clientType: "browser",
    };

    const noDevice = await createHarness();
    expect(
      thrown(() => noDevice.service.setPolicy(remoteOwner, { relayRequiresAuth: true })),
    ).toMatchObject({ name: "AccessError", code: "permission_denied" });
    expect(noDevice.service.getPolicy()).toMatchObject({ mode: "open", relayRequiresAuth: false });

    // The proven device is enrolled in the same write, so the next relay reconnect succeeds.
    const proven = await createHarness();
    const result = proven.service.setPolicy(
      { ...remoteOwner, provenDevice: device },
      { relayRequiresAuth: true },
    );
    expect(result.policy).toMatchObject({ mode: "open", relayRequiresAuth: true });
    expect(result.enrolledCredential).not.toBeNull();
    const reconnect = await proven.service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-laptop",
        clientType: "browser",
        capabilities: { device_auth: true },
      },
      transport: "relay",
      proof: proofOf(device),
    });
    expect(reconnect.kind).toBe("admitted");

    // Relay authentication does not evict a caller that reached the daemon directly.
    const direct = await createHarness();
    direct.service.setPolicy(
      { ...remoteOwner, transport: "direct" as const },
      { relayRequiresAuth: true },
    );
    expect(direct.service.getPolicy().relayRequiresAuth).toBe(true);

    const local = await createHarness();
    local.service.setPolicy(
      { ...remoteOwner, transport: "local_ipc" as const },
      { relayRequiresAuth: true },
    );
    expect(local.service.getPolicy().relayRequiresAuth).toBe(true);

    const withPassword = await createHarness({ password: "secret-pass" });
    withPassword.service.setPolicy(remoteOwner, { relayRequiresAuth: true });
    expect(withPassword.service.getPolicy().relayRequiresAuth).toBe(true);
  });

  test("a delegated manager cannot revoke the owner's pending device invitation", async () => {
    const { service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const manager = await admitNewAccount(service, "Manager", ["access.manage", "daemon.read"]);
    const { invitation } = service.createInvitation(ownerCaller, {
      targetKind: "existing_account",
      targetAccountId: "owner",
    });

    expect(thrown(() => service.revokeInvitation(manager.caller, invitation.id))).toMatchObject({
      name: "AccessError",
      code: "permission_denied",
    });
    expect(service.listInvitations(ownerCaller).map((entry) => entry.id)).toContain(invitation.id);

    expect(service.revokeInvitation(ownerCaller, invitation.id)).toEqual({
      invitationId: invitation.id,
      revoked: true,
    });
  });

  test("a delegated manager cannot revoke the owner's invitation after it expired", async () => {
    let currentTime = new Date("2026-01-01T00:00:00.000Z");
    const { service } = await createHarness({ now: () => currentTime });
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const manager = await admitNewAccount(service, "Manager", ["access.manage", "daemon.read"]);
    const { invitation } = service.createInvitation(ownerCaller, {
      targetKind: "existing_account",
      targetAccountId: "owner",
      expiresInMs: 60_000,
    });
    currentTime = new Date(currentTime.getTime() + 120_000);

    expect(thrown(() => service.revokeInvitation(manager.caller, invitation.id))).toMatchObject({
      name: "AccessError",
      code: "permission_denied",
    });
  });

  test("saving relay authentication that is already on does not enroll the caller's device", async () => {
    const { service } = await createHarness();
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Laptop",
      clientType: "browser",
    };
    const owner = {
      accountId: "owner",
      permissions: OWNER_PERMISSIONS,
      transport: "relay" as const,
    };
    service.setPolicy({ ...owner, provenDevice: device }, { relayRequiresAuth: true });

    const saved = service.setPolicy(
      { ...owner, provenDevice: { ...device, publicKeyB64: makeDeviceKeyPair().publicKeyB64 } },
      { relayRequiresAuth: true },
    );

    expect(saved.enrolledCredential).toBeNull();
  });

  test("invitations do not outlive an issuer that was revoked or lost the permissions they grant", async () => {
    const { service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const redeem = (token: string, label: string) =>
      service.resolveHello({
        hello: {
          type: "hello",
          protocolVersion: 1,
          clientId: `cid-${label}`,
          clientType: "browser",
          capabilities: { device_auth: true },
          invite: token,
        },
        proof: proofOf({
          alg: "ed25519",
          publicKeyB64: makeDeviceKeyPair().publicKeyB64,
          label,
          clientType: "browser",
        }),
      });

    const revokedIssuer = await admitNewAccount(service, "Revoked Issuer", [
      "access.manage",
      "daemon.read",
    ]);
    const fromRevoked = service.createInvitation(revokedIssuer.caller, {
      targetKind: "new_account",
      targetLabel: "Guest A",
      targetPermissions: ["daemon.read"],
    });
    await service.revokeAccount(ownerCaller, revokedIssuer.accountId);
    expect(service.listInvitations(ownerCaller)).toEqual([]);
    expect(await redeem(fromRevoked.token, "guest-a")).toMatchObject({
      kind: "rejected",
      reason: "invite_used",
    });

    const downgraded = await admitNewAccount(service, "Downgraded Issuer", [
      "access.manage",
      "daemon.read",
      "workspace.read",
    ]);
    const fromDowngraded = service.createInvitation(downgraded.caller, {
      targetKind: "new_account",
      targetLabel: "Guest B",
      targetPermissions: ["workspace.read"],
    });
    service.updateAccount(ownerCaller, {
      accountId: downgraded.accountId,
      permissions: ["access.manage", "daemon.read"],
    });
    expect(await redeem(fromDowngraded.token, "guest-b")).toMatchObject({
      kind: "rejected",
      reason: "invalid_invite",
    });
    expect(service.listAccounts(ownerCaller).accounts.map((account) => account.label)).toEqual([
      "Owner",
      "Downgraded Issuer",
    ]);
  });

  test("only the owner can relabel the owner, revoke its credentials, or invite onto its account", async () => {
    const { service } = await createHarness();
    const ownerDevice = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Owner Laptop",
      clientType: "browser",
    };
    const enrolled = service.setPolicy(
      { accountId: "owner", permissions: OWNER_PERMISSIONS, provenDevice: ownerDevice },
      { mode: "protected" },
    ).enrolledCredential!;
    const delegate = await admitNewAccount(service, "Delegate", OWNER_PERMISSIONS);

    expect(
      thrown(() => service.updateAccount(delegate.caller, { accountId: "owner", label: "Pwned" })),
    ).toMatchObject({ code: "permission_denied" });
    expect(service.getStatus("owner").currentAccount.label).toBe("Owner");

    expect(thrown(() => service.revokeCredential(delegate.caller, enrolled.id))).toMatchObject({
      code: "permission_denied",
    });
    expect(
      thrown(() =>
        service.createInvitation(delegate.caller, {
          targetKind: "existing_account",
          targetAccountId: "owner",
        }),
      ),
    ).toMatchObject({ code: "permission_denied" });
    await expect(
      service.setAccountAvatar(delegate.caller, {
        accountId: "owner",
        source: { type: "upload", data: PNG_1X1.toString("base64") },
      }),
    ).rejects.toMatchObject({ code: "permission_denied" });

    const stillEnrolled = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-owner",
        clientType: "browser",
        capabilities: { device_auth: true },
      },
      proof: proofOf(ownerDevice),
    });
    expect(stillEnrolled).toMatchObject({ kind: "admitted", admission: { accountId: "owner" } });

    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    expect(service.revokeCredential(ownerCaller, enrolled.id).revoked).toBe(true);
  });

  test("a collaborator lists and revokes only its own devices", async () => {
    const { service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    const bob = await admitNewAccount(service, "Bob", ACCESS_PERMISSION_PRESETS.collaborator);

    const aliceView = service.listAccounts(alice.caller).accounts;
    expect(aliceView.find((entry) => entry.id === alice.accountId)?.credentials).toEqual([
      expect.objectContaining({ id: alice.credentialId }),
    ]);
    for (const other of aliceView.filter((entry) => entry.id !== alice.accountId)) {
      expect(other.credentials).toBeUndefined();
      expect(other.permissions).toBeUndefined();
    }

    expect(thrown(() => service.revokeCredential(alice.caller, bob.credentialId))).toMatchObject({
      code: "permission_denied",
    });
    expect(
      thrown(() => service.revokeCredential(alice.caller, "cred_does_not_exist")),
    ).toMatchObject({ code: "permission_denied" });
    expect(
      service.listAccounts(ownerCaller).accounts.find((entry) => entry.id === bob.accountId)
        ?.credentials,
    ).toHaveLength(1);

    const events: string[] = [];
    service.subscribe((event) => events.push(event.kind));
    expect(service.revokeCredential(alice.caller, alice.credentialId)).toEqual({
      credentialId: alice.credentialId,
      revoked: true,
    });
    expect(events).toContain("credential_revoked");
    expect(
      service.listAccounts(alice.caller).accounts.find((entry) => entry.id === alice.accountId)
        ?.credentials,
    ).toEqual([]);
  });

  test("a caller with no account cannot revoke a credential", async () => {
    const { service } = await createHarness();
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);

    expect(
      thrown(() => service.revokeCredential({ permissions: ["daemon.read"] }, alice.credentialId)),
    ).toMatchObject({ code: "permission_denied" });
  });

  test("a delegated manager cannot relax the policy to one that admits unauthenticated clients as owner", async () => {
    const { service } = await createHarness();
    service.setPolicy(LOCAL_OWNER, { mode: "protected", relayRequiresAuth: true });
    const manager = await admitNewAccount(service, "Manager", ["access.manage", "daemon.read"]);

    expect(thrown(() => service.setPolicy(manager.caller, { mode: "open" }))).toMatchObject({
      name: "AccessError",
      code: "permission_denied",
    });
    expect(service.getPolicy()).toMatchObject({ mode: "protected", relayRequiresAuth: true });

    // Holding every owner permission is the same authority as the owner's.
    const delegate = await admitNewAccount(service, "Delegate", OWNER_PERMISSIONS);
    service.setPolicy(delegate.caller, { mode: "open" });
    expect(service.getPolicy().mode).toBe("open");

    // Tightening needs no more than access.manage.
    service.setPolicy(manager.caller, { mode: "protected" });
    expect(service.getPolicy().mode).toBe("protected");
  });

  test("invite-only relay cannot be turned off once it is on", async () => {
    const latched = {
      name: "AccessError",
      code: "invalid_input",
      message: "Invite-only relay cannot be turned off",
    };

    const relayOnly = await createHarness();
    relayOnly.service.setPolicy(LOCAL_OWNER, { relayRequiresAuth: true });
    expect(
      thrown(() => relayOnly.service.setPolicy(LOCAL_OWNER, { relayRequiresAuth: false })),
    ).toMatchObject(latched);

    // Turning access control on latches it in the same write, so turning it off leaves it.
    const enabled = await createHarness();
    enabled.service.setPolicy(LOCAL_OWNER, { mode: "protected" });
    expect(enabled.service.getPolicy()).toMatchObject({
      mode: "protected",
      relayRequiresAuth: true,
    });
    enabled.service.setPolicy(LOCAL_OWNER, { mode: "open" });
    expect(enabled.service.getPolicy()).toMatchObject({ mode: "open", relayRequiresAuth: true });
    expect(
      thrown(() => enabled.service.setPolicy(LOCAL_OWNER, { relayRequiresAuth: false })),
    ).toMatchObject(latched);
  });

  test.each([
    ["config.json", false],
    ["PASEO_PASSWORD", true],
  ])("a password from %s leaves access control as stored, on or off", async (_, fromEnv) => {
    const harness = await createHarness({ password: "secret-pass", passwordFromEnv: fromEnv });
    const off = { mode: "open", relayRequiresAuth: false };

    expect(harness.service.getStatus("owner").policy).toMatchObject(off);
    harness.service.setPolicy(LOCAL_OWNER, { mode: "protected" });
    expect(harness.service.getPolicy()).toMatchObject({ mode: "protected" });
    harness.service.setPolicy(LOCAL_OWNER, { mode: "open" });
    expect(harness.service.getPolicy()).toMatchObject({ mode: "open", relayRequiresAuth: true });
  });

  test.each([
    ["a device key", true],
    ["no device key", false],
  ])(
    "removing the password signs nobody in where no invite is mandatory: %s",
    async (_, hasKey) => {
      const harness = await createHarness();
      // Setting it on the store alone leaves access control off and the relay open.
      await harness.passwordStore.setPassword({
        password: "secret-pass",
        isLocalCredential: false,
      });
      const provenDevice = {
        alg: "ed25519" as const,
        publicKeyB64: makeDeviceKeyPair().publicKeyB64,
        label: "Phone",
        clientType: "mobile",
      };

      const removal = harness.service.prepareForPasswordRemoval({
        accountId: "owner",
        transport: "relay",
        ...(hasKey ? { provenDevice } : {}),
      });

      expect(removal).toEqual({ kind: "no_sign_in_needed" });
    },
  );

  test("removing the password signs the device in where only the relay requires an invite", async () => {
    const harness = await createHarness();
    harness.service.setPolicy(LOCAL_OWNER, { relayRequiresAuth: true });
    await harness.passwordStore.setPassword({ password: "secret-pass", isLocalCredential: false });
    const provenDevice = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Phone",
      clientType: "mobile",
    };

    // The route in use needs no invite; the relay still does.
    const removal = harness.service.prepareForPasswordRemoval({
      accountId: "owner",
      transport: "direct",
      provenDevice,
    });

    expect(removal).toMatchObject({ kind: "signed_in", stored: true });
  });

  test("answers isInviteMandatoryOn and isInviteMandatoryOnAnyRoute consistently across routes and policies", async () => {
    const { service } = await createHarness();

    expect({
      local: service.isInviteMandatoryOn("local"),
      direct: service.isInviteMandatoryOn("direct"),
      relay: service.isInviteMandatoryOn("relay"),
      any: service.isInviteMandatoryOnAnyRoute(),
    }).toEqual({ local: false, direct: false, relay: false, any: false });

    service.setPolicy(LOCAL_OWNER, { relayRequiresAuth: true });
    expect({
      local: service.isInviteMandatoryOn("local"),
      direct: service.isInviteMandatoryOn("direct"),
      relay: service.isInviteMandatoryOn("relay"),
      any: service.isInviteMandatoryOnAnyRoute(),
    }).toEqual({ local: false, direct: false, relay: true, any: true });
    expect(await service.admitHttpRequest({ localIpc: false, bearerToken: null })).toEqual({
      ok: true,
      accountId: "owner",
      authMethod: "unprotected",
    });

    service.setPolicy(LOCAL_OWNER, { mode: "protected" });
    expect({
      local: service.isInviteMandatoryOn("local"),
      direct: service.isInviteMandatoryOn("direct"),
      relay: service.isInviteMandatoryOn("relay"),
      any: service.isInviteMandatoryOnAnyRoute(),
    }).toEqual({ local: false, direct: true, relay: true, any: true });
    expect(await service.admitHttpRequest({ localIpc: false, bearerToken: null })).toEqual({
      ok: false,
      status: 401,
      throttled: false,
    });
  });

  test("refuses acting-device enrollment when the caller's key belongs to another account across all three actions", async () => {
    const createConflictingSetup = async () => {
      const harness = await createHarness({ password: "secret-pass" });
      const { service } = harness;
      const collaborator = await admitNewAccount(
        service,
        "Collaborator",
        ACCESS_PERMISSION_PRESETS.collaborator,
      );
      const collaboratorDevice = {
        alg: "ed25519" as const,
        publicKeyB64: collaborator.provenDevice.publicKeyB64,
        label: "Shared Laptop",
        clientType: "browser",
      };
      const ownerCaller = {
        accountId: "owner",
        permissions: OWNER_PERMISSIONS,
        transport: "direct" as const,
        provenDevice: collaboratorDevice,
      };
      return { service, collaborator, ownerCaller };
    };

    // 1. Turning on access control refuses and leaves policy open.
    const onTurnOn = await createConflictingSetup();
    expect(
      thrown(() => onTurnOn.service.setPolicy(onTurnOn.ownerCaller, { mode: "protected" })),
    ).toMatchObject({ name: "AccessError", code: "device_key_conflict" });
    expect(onTurnOn.service.getPolicy()).toMatchObject({
      mode: "open",
      relayRequiresAuth: false,
    });

    // 2. Requiring invites over relay refuses and leaves policy open.
    const onRelay = await createConflictingSetup();
    expect(
      thrown(() => onRelay.service.setPolicy(onRelay.ownerCaller, { relayRequiresAuth: true })),
    ).toMatchObject({ name: "AccessError", code: "device_key_conflict" });
    expect(onRelay.service.getPolicy()).toMatchObject({
      mode: "open",
      relayRequiresAuth: false,
    });

    // 3. Removing the host password where any route requires invites refuses as locked_out.
    const onRemove = await createConflictingSetup();
    onRemove.service.setPolicy(LOCAL_OWNER, { relayRequiresAuth: true });
    expect(onRemove.service.prepareForPasswordRemoval(onRemove.ownerCaller)).toEqual({
      kind: "locked_out",
    });
    // Collaborator's saved sign-in remains untouched under its own account.
    const accounts = onRemove.service.listAccounts(LOCAL_OWNER).accounts;
    const ownerAccount = accounts.find((account) => account.id === "owner");
    const collabAccount = accounts.find(
      (account) => account.id === onRemove.collaborator.accountId,
    );
    expect(ownerAccount?.credentials).toEqual([]);
    expect(collabAccount?.credentials?.map((c) => c.publicKeyB64)).toContain(
      onRemove.collaborator.provenDevice.publicKeyB64,
    );
  });

  test("never enrolls a local IPC caller during policy changes or password removal", async () => {
    const harness = await createHarness({ password: "secret-pass" });
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Local Desktop",
      clientType: "browser",
    };
    const localCaller = {
      accountId: "owner",
      permissions: OWNER_PERMISSIONS,
      transport: "local_ipc" as const,
      provenDevice: device,
    };

    const policyChange = harness.service.setPolicy(localCaller, { mode: "protected" });
    expect(policyChange.enrolledCredential).toBeNull();
    expect(harness.service.prepareForPasswordRemoval(localCaller)).toEqual({
      kind: "no_sign_in_needed",
    });
    expect(harness.service.listAccounts(LOCAL_OWNER).accounts[0]?.credentials).toEqual([]);
  });

  test("admits a stale localCredential when passwordless and rejects a replayed localCredential when a password is set", async () => {
    const open = await createHarness();
    const withPassword = await createHarness({ password: "secret-pass" });
    const hello = {
      type: "hello" as const,
      protocolVersion: 1,
      clientId: "cid-local-replay",
      clientType: "browser" as const,
      auth: { kind: "localCredential" as const, token: "stale" },
    };

    expect(await open.service.resolveHello({ hello })).toMatchObject({
      kind: "admitted",
      admission: { principalId: "owner", authMethod: "unprotected" },
    });
    expect(await withPassword.service.resolveHello({ hello })).toMatchObject({
      kind: "rejected",
      reason: "incorrect_password",
    });
  });

  test("a socket admitted on open is answered at once, whatever its hello brings", async () => {
    const { service } = await createHarness({ password: "secret-pass" });
    const local = { authMethod: "local_credential" as const };

    expect(
      service.resolveHello({
        hello: {
          type: "hello",
          protocolVersion: 1,
          clientId: "cid-desktop",
          clientType: "browser",
          capabilities: { device_auth: true },
          auth: { kind: "password", password: "wrong-pass" },
          device: { alg: "ed25519", publicKeyB64: makeDeviceKeyPair().publicKeyB64 },
        },
        passwordOnOpen: "wrong-pass",
        admittedOnOpen: local,
      }),
    ).toEqual({ kind: "admitted", admission: local });
  });

  test("the host password that counts is the one set when the device has signed its challenge", async () => {
    const passwordStore = new DaemonPasswordStore({
      initialHash: await hashDaemonPasswordAsync("old-pass"),
    });
    const { service } = await createHarness({ passwordStore });
    let asked = 0;
    const evidenceWith = (password: string) => ({
      hello: {
        type: "hello" as const,
        protocolVersion: 1,
        clientId: "cid-browser",
        clientType: "browser" as const,
        capabilities: { device_auth: true },
        auth: { kind: "password" as const, password },
        device: { alg: "ed25519" as const, publicKeyB64: makeDeviceKeyPair().publicKeyB64 },
      },
      signInPlugins: {
        areInstalled: async () => true,
        authenticate: async () => {
          asked += 1;
          return { kind: "abstain" as const };
        },
      },
    });
    const sendsOld = evidenceWith("old-pass");
    const sendsNew = evidenceWith("new-pass");
    const oldChallenge = await service.resolveHello(sendsOld);
    const newChallenge = await service.resolveHello(sendsNew);
    if (oldChallenge.kind !== "challenge") throw new Error("expected a challenge");
    if (newChallenge.kind !== "challenge") throw new Error("expected a challenge");
    asked = 0;

    passwordStore.reloadFromPersisted(await hashDaemonPasswordAsync("new-pass"));

    expect(await service.resolveHello({ ...sendsNew, proof: newChallenge.proof })).toMatchObject({
      kind: "admitted",
      admission: { authMethod: "password" },
    });
    expect(asked).toBe(0);
    expect(await service.resolveHello({ ...sendsOld, proof: oldChallenge.proof })).toMatchObject({
      kind: "rejected",
      reason: "incorrect_password",
    });
    expect(asked).toBe(1);
  });

  test("a malformed device key is refused before a plugin is asked", async () => {
    const { service } = await createHarness();
    let asked = 0;

    expect(
      await service.resolveHello({
        hello: {
          type: "hello",
          protocolVersion: 1,
          clientId: "cid-browser",
          clientType: "browser",
          capabilities: { device_auth: true },
          device: { alg: "ed25519", publicKeyB64: "not-a-key" },
        },
        signInPlugins: {
          areInstalled: async () => true,
          authenticate: async () => {
            asked += 1;
            return { kind: "abstain" };
          },
        },
      }),
    ).toMatchObject({ kind: "rejected", reason: "invalid_credential" });
    expect(asked).toBe(0);
  });

  test.each([
    { host: "no sign-in required", sends: undefined },
    { host: "an invite required", sends: undefined, invitesRequired: true },
    { host: "a password and none sent", password: "host-pass", sends: undefined },
    { host: "a password and a wrong one sent", password: "host-pass", sends: "wrong-pass" },
    { host: "a password and the right one sent", password: "host-pass", sends: "host-pass" },
  ])(
    "on a host with $host, a removed saved sign-in is answered, and asks the plugins, as a new key does",
    async ({ password, sends, invitesRequired }) => {
      const { service } = await createHarness({ password });
      if (invitesRequired) service.setPolicy(LOCAL_OWNER, { mode: "protected" });
      const signedOut = await admitNewAccount(service, "Alice", [...OWNER_PERMISSIONS]);
      service.revokeCredential(LOCAL_OWNER, signedOut.credentialId);
      const removed = await admitNewAccount(service, "Bob", [...OWNER_PERMISSIONS]);
      await service.revokeAccount(LOCAL_OWNER, removed.accountId);

      const connect = async (device: ProvenDeviceIdentity) => {
        const asked: unknown[] = [];
        const answer = await service.resolveHello({
          hello: {
            type: "hello",
            protocolVersion: 1,
            clientId: "cid-browser",
            clientType: "browser",
            capabilities: { device_auth: true },
            ...(sends ? { auth: { kind: "password", password: sends } } : {}),
          },
          proof: proofOf(device),
          signInPlugins: {
            areInstalled: async () => true,
            authenticate: async (options) => {
              asked.push(options);
              return { kind: "abstain" };
            },
          },
        });
        const got =
          answer.kind === "admitted"
            ? {
                accountId: answer.admission.accountId,
                authMethod: answer.admission.authMethod,
                savedSignIn: Boolean(answer.admission.credentialId),
              }
            : answer;
        return { got, asked };
      };

      const newKey = await connect({
        ...signedOut.provenDevice,
        publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      });

      expect(await connect(signedOut.provenDevice)).toEqual(newKey);
      expect(await connect(removed.provenDevice)).toEqual(newKey);
    },
  );

  test.each([
    {
      answers: "refuses",
      answer: { kind: "rejected" as const, reason: "sso_denied" },
      outcome: { kind: "rejected", reason: "sso_denied" },
    },
    {
      answers: "names another account",
      answer: { kind: "admitted" as const, admission: { accountId: "bob" } },
      outcome: { kind: "admitted", admission: { accountId: "bob" } },
    },
    {
      answers: "abstains",
      answer: { kind: "abstain" as const },
      outcome: { kind: "rejected", reason: "auth_required" },
    },
  ])(
    "a plugin that $answers is asked once when the password is removed while a wrong one is compared",
    async ({ answer, outcome }) => {
      const comparison = gate();
      const passwordStore = new DaemonPasswordStore({
        initialHash: await hashDaemonPasswordAsync("host-pass"),
        comparePassword: async () => {
          await comparison.pass();
          return false;
        },
      });
      const { service } = await createHarness({ passwordStore });
      service.setPolicy(LOCAL_OWNER, { mode: "protected" });
      let asked = 0;
      const evidence = {
        hello: {
          type: "hello" as const,
          protocolVersion: 1,
          clientId: "cid-browser",
          clientType: "browser" as const,
          capabilities: { device_auth: true },
          auth: { kind: "password" as const, password: "wrong-in-hello" },
          device: { alg: "ed25519" as const, publicKeyB64: makeDeviceKeyPair().publicKeyB64 },
        },
        // A second wrong password, judged once the host has none left to compare it to.
        passwordOnOpen: "wrong-on-open",
        signInPlugins: {
          areInstalled: async () => true,
          authenticate: async () => {
            asked += 1;
            return answer;
          },
        },
      };
      const signIn = async () => {
        const first = await service.resolveHello(evidence);
        if (first.kind !== "challenge") return first;
        return service.resolveHello({ ...evidence, proof: first.proof });
      };
      const resolving = signIn();
      await comparison.enteredDuring(resolving);

      passwordStore.reloadFromPersisted(undefined);
      comparison.release();

      expect(await resolving).toMatchObject(outcome);
      expect(asked).toBe(1);
    },
  );

  test("a plugin that does not recognize a device ends only an attempt made with plugin credentials", async () => {
    const { service } = await createHarness();
    const hello = {
      type: "hello" as const,
      protocolVersion: 1,
      clientId: "cid-browser",
      clientType: "browser" as const,
    };
    const signInPlugins = {
      areInstalled: async () => true,
      authenticate: async ({ requireMatch }: { requireMatch: boolean }) =>
        requireMatch
          ? { kind: "rejected" as const, reason: "auth_required" }
          : { kind: "abstain" as const },
    };
    const auth = { kind: "plugin" as const, pluginId: "sso" };

    expect(await service.resolveHello({ hello: { ...hello, auth }, signInPlugins })).toMatchObject({
      kind: "rejected",
      reason: "auth_required",
    });
    expect(await service.resolveHello({ hello, signInPlugins })).toMatchObject({
      kind: "admitted",
    });
  });

  test("an avatar download that overlaps an upload returns the image with its own revision", async () => {
    const { service } = await createHarness();
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);

    const upload = service.setAccountAvatar(alice.caller, {
      source: { type: "upload", data: PNG_1X1.toString("base64") },
    });
    const download = service.getAccountAvatar(alice.accountId);
    const uploaded = await upload;

    await expect(download).resolves.toEqual({
      accountId: alice.accountId,
      avatarRevision: uploaded.avatarRevision,
      avatar: { data: PNG_1X1.toString("base64"), mimeType: "image/png" },
    });
  });

  test("an account edit answers with the entry the caller is allowed to see in the directory", async () => {
    const { service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);

    const selfEdit = service.updateAccount(alice.caller, { label: "Alice M." });
    expect(selfEdit.account).toEqual(
      service.listAccounts(alice.caller).accounts.find((entry) => entry.id === alice.accountId),
    );
    expect(selfEdit.account.credentials).toHaveLength(1);

    const managed = service.updateAccount(ownerCaller, {
      accountId: alice.accountId,
      label: "Alice Dev",
    });
    expect(managed.account.credentials).toHaveLength(1);
  });

  test("upgrades a version 1 database in place, keeping accounts, devices and invitations", async () => {
    const dir = await createTempDir("paseo-access-migration-", { cleanup: "manual" });
    cleanups.push(() => removeTempDir(dir));
    const file = path.join(dir, "paseo.db");
    const logger = pino({ level: "silent" });
    const versionOne = { name: "access", migrations: accessSchema.migrations.slice(0, 1) };
    const createdAt = "2026-12-18T10:00:00.000Z";
    const keys = {
      owner: makeDeviceKeyPair(),
      acc_user: makeDeviceKeyPair(),
      acc_svc: makeDeviceKeyPair(),
    };
    const inviteToken = "paseo_inv_from_version_one";

    const before = openDaemonDatabase({ path: file, modules: [versionOne], logger });
    cleanups.push(() => before.close());
    before.write((sql) => {
      const insertAccount =
        "INSERT INTO accounts (id, kind, label, avatar_revision, permissions_json, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?)";
      const permissions = JSON.stringify(["workspace.read"]);
      sql.run("UPDATE accounts SET label = 'Mo' WHERE id = 'owner'");
      sql.run(insertAccount, "acc_user", "user", "Alex", "custom:1", permissions, createdAt, null);
      const later = "2026-12-18T11:00:00.000Z";
      sql.run(insertAccount, "acc_svc", "service", "CI", null, permissions, later, null);
      sql.run(insertAccount, "acc_gone", "user", "Sam", null, permissions, createdAt, createdAt);
      for (const [accountId, key] of Object.entries(keys)) {
        sql.run(
          "INSERT INTO device_credentials (id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at) VALUES (?, ?, 'ed25519', ?, 'device', 'cli', ?, ?, NULL)",
          `cred_${accountId}`,
          accountId,
          key.publicKeyB64,
          createdAt,
          createdAt,
        );
      }
      sql.run(
        "INSERT INTO pairing_invitations (id, token_hash, target_kind, target_account_id, target_label, target_permissions_json, expires_at, created_by_account_id, created_at, consumed_at) VALUES ('inv_1', ?, 'existing_account', 'acc_svc', 'CI', NULL, '2999-01-01T00:00:00.000Z', 'owner', ?, NULL)",
        createHash("sha256").update(inviteToken).digest("hex"),
        createdAt,
      );
    });
    before.close();

    const database = openDaemonDatabase({ path: file, modules: [accessSchema], logger });
    cleanups.push(() => database.close());
    const service = new AccessService({
      database,
      paseoHome: dir,
      serverId: "srv",
      daemonPublicKeyB64: makeDeviceKeyPair().publicKeyB64,
      hostSigningKey: generateDeviceKeypair(),
    });

    const { accounts, invitations } = service.listAccounts({
      accountId: "owner",
      permissions: OWNER_PERMISSIONS,
    });
    const migrated = (input: {
      id: string;
      service: boolean;
      label: string;
      avatarRevision?: string;
      permissions?: readonly DaemonPermission[];
    }) => ({
      avatarRevision: null,
      permissions: ["workspace.read"],
      ...input,
      metadata: {},
      createdAt: expect.any(String),
      credentials: [expect.objectContaining({ id: `cred_${input.id}` })],
    });
    expect(accounts).toEqual([
      migrated({ id: "owner", service: false, label: "Mo", permissions: OWNER_PERMISSIONS }),
      migrated({ id: "acc_user", service: false, label: "Alex", avatarRevision: "custom:1" }),
      migrated({ id: "acc_svc", service: true, label: "CI" }),
    ]);
    expect(service.getAccountPermissions("acc_gone")).toBeNull();
    expect(invitations?.map((invitation) => invitation.targetAccountId)).toEqual(["acc_svc"]);

    const redeemed = await service.resolveHello({
      hello: {
        type: "hello",
        protocolVersion: 1,
        clientId: "cid-ci",
        clientType: "cli",
        capabilities: { device_auth: true },
        invite: inviteToken,
      },
      proof: proofOf({
        alg: "ed25519",
        publicKeyB64: makeDeviceKeyPair().publicKeyB64,
        label: "CI runner",
        clientType: "cli",
      }),
    });
    expect(redeemed).toMatchObject({ kind: "admitted", admission: { accountId: "acc_svc" } });

    // Credentials and invitations still hold their foreign keys on the accounts they named.
    expect(database.read((sql) => sql.all("PRAGMA foreign_key_check"))).toEqual([]);
    expect(database.read((sql) => sql.all("PRAGMA foreign_key_list(pairing_invitations)"))).toEqual(
      expect.arrayContaining(
        ["target_account_id", "created_by_account_id"].map((from) =>
          expect.objectContaining({ from, table: "accounts", to: "id" }),
        ),
      ),
    );
    const deleteAlex = (sql: WriteSql) => sql.run("DELETE FROM accounts WHERE id = 'acc_user'");
    expect(() => database.write(deleteAlex)).toThrow(/FOREIGN KEY/);
    database.close();
    expect(() => openDaemonDatabase({ path: file, modules: [versionOne], logger })).toThrow(
      DatabaseSchemaTooNewError,
    );
  });

  test("patches account metadata key by key, and only for an account manager", async () => {
    const { service } = await createHarness();
    const ownerCaller = { accountId: "owner", permissions: OWNER_PERMISSIONS };
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    const listedAlice = () =>
      service.listAccounts(ownerCaller).accounts.find((entry) => entry.id === alice.accountId);
    expect(listedAlice()).toMatchObject({ service: false, metadata: {} });

    service.updateAccount(ownerCaller, {
      accountId: alice.accountId,
      metadata: { unixUser: "alice", groups: ["eng"], temporary: true },
    });
    const events: AccessChangeEvent[] = [];
    service.subscribe((event) => events.push(event));
    const patched = service.updateAccount(ownerCaller, {
      accountId: alice.accountId,
      metadata: { groups: ["ops"], temporary: null },
    });

    expect(patched.account.metadata).toEqual({ unixUser: "alice", groups: ["ops"] });
    expect(listedAlice()?.metadata).toEqual({ unixUser: "alice", groups: ["ops"] });
    expect(events).toEqual([
      {
        kind: "account_updated",
        accountId: alice.accountId,
        labelChanged: false,
        permissionsChanged: false,
        actor: {
          accountId: ownerCaller.accountId,
          provenDevice: undefined,
          transport: ownerCaller.transport,
          sessionId: undefined,
        },
      },
      { kind: "accounts_changed" },
    ]);

    expect(() => service.updateAccount(alice.caller, { metadata: { unixUser: "root" } })).toThrow(
      expect.objectContaining({ code: "permission_denied" }),
    );

    const renamed = service.updateAccount(alice.caller, { label: "Alice M." });
    expect(renamed.account).not.toHaveProperty("metadata");
    expect(listedAlice()?.metadata).toEqual({ unixUser: "alice", groups: ["ops"] });

    const directory = service.listAccounts(alice.caller).accounts;
    expect(directory).toEqual([
      { id: "owner", service: false, label: "Owner", avatarRevision: null },
      {
        id: alice.accountId,
        service: false,
        label: "Alice M.",
        avatarRevision: null,
        credentials: [expect.objectContaining({ id: alice.credentialId })],
      },
    ]);
  });

  test("a throwing listener never fails an already-committed operation or starves other listeners", async () => {
    const { service } = await createHarness();
    const seen: string[] = [];
    service.subscribe(() => {
      throw new Error("listener boom");
    });
    service.subscribe((event) => seen.push(event.kind));

    expect(() => service.setPolicy(LOCAL_OWNER, { mode: "protected" })).not.toThrow();
    expect(service.isInviteMandatoryOn("direct")).toBe(true);
    expect(seen).toContain("policy_changed");

    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    await expect(service.revokeAccount(LOCAL_OWNER, alice.accountId)).resolves.toMatchObject({
      revoked: true,
    });
    expect(seen).toContain("account_revoked");
  });

  test("tags policy changes with the session that made them", async () => {
    const { service } = await createHarness();
    const events: AccessChangeEvent[] = [];
    service.subscribe((event) => events.push(event));

    service.setPolicy(
      {
        accountId: "owner",
        permissions: OWNER_PERMISSIONS,
        transport: "local_ipc" as const,
        sessionId: "s-1",
      },
      { mode: "protected" },
    );
    expect(events.find((event) => event.kind === "policy_changed")).toMatchObject({
      originSessionId: "s-1",
    });
  });

  test("keeps the previous avatar when the database update fails after the file was written", async () => {
    const { service, writes } = await createHarness();
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    await service.setAccountAvatar(alice.caller, {
      source: { type: "upload", data: PNG_1X1.toString("base64") },
    });
    const expectedAvatar = { data: PNG_1X1.toString("base64"), mimeType: "image/png" };

    writes.fail = true;
    await expect(
      service.setAccountAvatar(alice.caller, {
        source: { type: "upload", data: makeWebp(64, 64).toString("base64") },
      }),
    ).rejects.toThrow("injected write failure");
    await expect(
      service.setAccountAvatar(alice.caller, { source: { type: "default" } }),
    ).rejects.toThrow("injected write failure");
    writes.fail = false;

    const fetched = await service.getAccountAvatar(alice.accountId);
    expect(fetched.avatar).toEqual(expectedAvatar);
  });

  test("rejects avatar uploads that are not strict base64 before decoding them", async () => {
    const { service } = await createHarness();
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    const valid = PNG_1X1.toString("base64");
    const upload = (data: string) =>
      service.setAccountAvatar(alice.caller, { source: { type: "upload", data } });

    for (const data of [
      `!!${valid}`,
      ` ${valid}`,
      `${valid}\n`,
      `${valid.slice(0, 4)}-_${valid.slice(6)}`,
      valid.slice(0, -1),
    ]) {
      await expect(upload(data), JSON.stringify(data)).rejects.toMatchObject({
        code: "invalid_avatar",
      });
    }
    await expect(upload(valid)).resolves.toMatchObject({ accountId: alice.accountId });
  });

  test("migrates v2 access tables to v3 preserving accounts, credentials, and invitations and enforcing unique external subjects", async () => {
    const dir = await createTempDir("paseo-access-v3-mig-");
    try {
      const dbPath = path.join(dir, "state.db");
      const logger = pino({ level: "silent" });
      const v2Schema = {
        name: accessSchema.name,
        migrations: accessSchema.migrations.slice(0, 2),
      };
      const v2Db = openDaemonDatabase({ path: dbPath, modules: [v2Schema], logger });
      const legacyPubKey = Buffer.from(ed25519.keygen().publicKey).toString("base64");
      try {
        v2Db.write((sql) => {
          sql.run(
            "INSERT INTO accounts (id, service, label, permissions_json, avatar_revision, metadata_json, created_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            "acc_legacy",
            0,
            "Legacy User",
            JSON.stringify(["workspace.read"]),
            null,
            JSON.stringify({ team: "core" }),
            "2026-01-01T00:00:00.000Z",
            null,
          );
          sql.run(
            "INSERT INTO device_credentials (id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            "cred_legacy",
            "acc_legacy",
            "ed25519",
            legacyPubKey,
            "Legacy Laptop",
            "cli",
            "2026-01-01T00:00:00.000Z",
            "2026-01-01T00:00:00.000Z",
            null,
          );
          sql.run(
            "INSERT INTO pairing_invitations (id, token_hash, target_kind, target_account_id, target_label, target_permissions_json, expires_at, created_by_account_id, created_at, consumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            "inv_legacy",
            "hash_legacy_123",
            "existing_account",
            "acc_legacy",
            "Legacy User",
            null,
            "2099-01-01T00:00:00.000Z",
            "owner",
            "2026-01-01T00:00:00.000Z",
            null,
          );
        });
      } finally {
        v2Db.close();
      }

      const v3Schema = {
        name: accessSchema.name,
        migrations: accessSchema.migrations.slice(0, 3),
      };
      const v3Db = openDaemonDatabase({ path: dbPath, modules: [v3Schema], logger });
      try {
        const versionRow = v3Db.read((sql) =>
          sql.get<{ version: number }>(
            "SELECT version FROM schema_versions WHERE module = ?",
            accessSchema.name,
          ),
        );
        expect(versionRow?.version).toBe(3);

        const legacyAccount = v3Db.read((sql) =>
          sql.get<{
            label: string;
            metadata_json: string;
            external_provider: string | null;
            external_subject: string | null;
          }>(
            "SELECT label, metadata_json, external_provider, external_subject FROM accounts WHERE id = ?",
            "acc_legacy",
          ),
        );
        expect(legacyAccount).toEqual({
          label: "Legacy User",
          metadata_json: JSON.stringify({ team: "core" }),
          external_provider: null,
          external_subject: null,
        });

        const legacyCred = v3Db.read((sql) =>
          sql.get<{ account_id: string; public_key_b64: string }>(
            "SELECT account_id, public_key_b64 FROM device_credentials WHERE id = ?",
            "cred_legacy",
          ),
        );
        expect(legacyCred).toEqual({ account_id: "acc_legacy", public_key_b64: legacyPubKey });

        const legacyInvite = v3Db.read((sql) =>
          sql.get<{ target_account_id: string; created_by_account_id: string }>(
            "SELECT target_account_id, created_by_account_id FROM pairing_invitations WHERE id = ?",
            "inv_legacy",
          ),
        );
        expect(legacyInvite).toEqual({
          target_account_id: "acc_legacy",
          created_by_account_id: "owner",
        });

        // Partial index allows multiple local accounts with NULL external columns
        v3Db.write((sql) => {
          sql.run(
            "INSERT INTO accounts (id, service, label, permissions_json, metadata_json, created_at) VALUES (?, ?, ?, ?, ?, ?)",
            "acc_local_2",
            0,
            "Local 2",
            JSON.stringify(["workspace.read"]),
            "{}",
            "2026-01-01T00:00:00.000Z",
          );
          sql.run(
            "INSERT INTO accounts (id, service, label, permissions_json, metadata_json, created_at, external_provider, external_subject) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
            "acc_ext_1",
            0,
            "Ext 1",
            JSON.stringify(["workspace.read"]),
            "{}",
            "2026-01-02T00:00:00.000Z",
            "okta",
            "sub-1",
          );
        });

        const insertDuplicateExternal = () =>
          v3Db.write((sql) => {
            sql.run(
              "INSERT INTO accounts (id, service, label, permissions_json, metadata_json, created_at, external_provider, external_subject) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
              "acc_ext_2",
              0,
              "Duplicate Ext",
              JSON.stringify(["workspace.read"]),
              "{}",
              "2026-01-03T00:00:00.000Z",
              "okta",
              "sub-1",
            );
          });
        expect(insertDuplicateExternal).toThrow(
          /UNIQUE constraint failed: accounts\.external_provider, accounts\.external_subject/,
        );
      } finally {
        v3Db.close();
      }
    } finally {
      await removeTempDir(dir);
    }
  });

  test.each([
    { expiry: "no expiry", expiresAt: null, works: true },
    { expiry: "an expiry still ahead", expiresAt: LATER, works: true },
    { expiry: "an expiry of this instant", expiresAt: NOW, works: false },
    { expiry: "a past expiry", expiresAt: EARLIER, works: false },
    { expiry: "an unreadable expiry", expiresAt: "not-a-date", works: false },
  ])("a saved sign-in with $expiry works: $works", async ({ expiresAt, works }) => {
    const { service, database } = await createExpiryHarness();
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    const key = alice.provenDevice.publicKeyB64;
    const lastUsedAt = "2026-01-01T00:00:00.000Z";
    database.write((sql) => sql.run("UPDATE device_credentials SET last_used_at = ?", lastUsedAt));
    setExpiry(database, alice.credentialId, expiresAt);
    const listed = works ? [expect.objectContaining({ id: alice.credentialId })] : [];
    const aliceIn = (caller: typeof LOCAL_OWNER | typeof alice.caller) =>
      service.listAccounts(caller).accounts.find((entry) => entry.id === alice.accountId);

    expect(aliceIn(LOCAL_OWNER)?.credentials).toEqual(listed);
    expect(aliceIn(alice.caller)?.credentials).toEqual(listed);
    expect(service.updateAccount(alice.caller, { label: "Al" }).account.credentials).toEqual(
      listed,
    );
    expect(
      service.refreshAdmission({ credentialId: alice.credentialId, authMethod: "device_key" }),
    ).toMatchObject(works ? { kind: "admitted" } : { reason: "credential_revoked" });
    expect(await sayHello(service, alice.provenDevice)).toMatchObject(
      works ? { kind: "admitted" } : { kind: "rejected", reason: "auth_required" },
    );
    expect(storedCredential(database, key)?.last_used_at).toBe(works ? NOW : lastUsedAt);
  });

  test.each([
    { expiry: "an expiry still ahead", expiresAt: LATER },
    { expiry: "a past expiry", expiresAt: EARLIER },
  ])("an invite signs in a key with $expiry for good", async ({ expiresAt }) => {
    const { service, database } = await createExpiryHarness();
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    setExpiry(database, alice.credentialId, expiresAt);
    const { token } = service.createInvitation(LOCAL_OWNER, {
      targetKind: "existing_account",
      targetAccountId: alice.accountId,
    });

    // The id stays, so signing the device out also ends what it opened before the expiry.
    expect(await sayHello(service, alice.provenDevice, { invite: token })).toMatchObject({
      kind: "admitted",
      admission: { accountId: alice.accountId, credentialId: alice.credentialId },
    });
    expect(storedCredential(database, alice.provenDevice.publicKeyB64)?.expires_at).toBeNull();
  });

  test("the host password signs an expired key in for good", async () => {
    const { service, database } = await createExpiryHarness({ password: "secret-pass" });
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Phone",
      clientType: "browser",
    };
    const first = await sayHello(service, device, { password: "secret-pass" });
    if (first.kind !== "admitted") throw new Error(`expected admission, got ${first.kind}`);
    setExpiry(database, first.admission.credentialId!, EARLIER);

    expect(await sayHello(service, device, { password: "secret-pass" })).toMatchObject({
      kind: "admitted",
      admission: { authMethod: "password" },
    });
    expect(storedCredential(database, device.publicKeyB64)?.expires_at).toBeNull();
  });

  test.each([
    {
      action: "a policy change",
      keepSignedIn: (service: AccessService, device: ProvenDeviceIdentity) => {
        const caller = { ...LOCAL_OWNER, transport: "direct" as const, provenDevice: device };
        service.setPolicy(caller, { mode: "protected" });
      },
    },
    {
      action: "password removal",
      keepSignedIn: (service: AccessService, device: ProvenDeviceIdentity) => {
        service.prepareForPasswordRemoval({
          accountId: "owner",
          transport: "direct",
          provenDevice: device,
        });
      },
    },
  ])("$action keeping the caller signed in leaves its expiry alone", async ({ keepSignedIn }) => {
    const { service, database } = await createExpiryHarness({ password: "secret-pass" });
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Laptop",
      clientType: "browser",
    };
    const { token } = service.createInvitation(LOCAL_OWNER, {
      targetKind: "existing_account",
      targetAccountId: "owner",
    });
    const signIn = await sayHello(service, device, { invite: token });
    if (signIn.kind !== "admitted") throw new Error(`expected admission, got ${signIn.kind}`);
    setExpiry(database, signIn.admission.credentialId!, LATER);

    keepSignedIn(service, { ...device, label: "Work laptop" });

    expect(storedCredential(database, device.publicKeyB64)?.expires_at).toBe(LATER);
    expect(service.listAccounts(LOCAL_OWNER).accounts[0]?.credentials).toEqual([
      expect.objectContaining({ id: signIn.admission.credentialId, label: "Work laptop" }),
    ]);
  });

  test("a caller on a saved sign-in cannot renew it by keeping itself signed in", async () => {
    const { service, database } = await createExpiryHarness();
    const { token } = service.createInvitation(LOCAL_OWNER, {
      targetKind: "existing_account",
      targetAccountId: "owner",
    });
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Laptop",
      clientType: "browser",
    };
    const signIn = await sayHello(service, device, { invite: token });
    if (signIn.kind !== "admitted") throw new Error(`expected admission, got ${signIn.kind}`);
    const { credentialId } = signIn.admission;
    // The connection outlives its sign-in: nothing closes it when the expiry passes.
    setExpiry(database, credentialId!, EARLIER);
    database.write((sql) =>
      sql.run(
        "UPDATE device_credentials SET last_used_at = ? WHERE id = ?",
        EARLIER,
        credentialId!,
      ),
    );

    service.setPolicy(
      { ...LOCAL_OWNER, transport: "direct", provenDevice: device, credentialId },
      { mode: "protected" },
    );

    expect(storedCredential(database, device.publicKeyB64)).toEqual({
      expires_at: EARLIER,
      last_used_at: EARLIER,
    });
  });

  test("an expired sign-in does not hold its key against another account", async () => {
    const { service, database } = await createExpiryHarness();
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    setExpiry(database, alice.credentialId, EARLIER);
    const { token } = service.createInvitation(LOCAL_OWNER, {
      targetKind: "new_account",
      targetLabel: "Bob",
      targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
    });

    expect(await sayHello(service, alice.provenDevice, { invite: token })).toMatchObject({
      kind: "admitted",
      admission: { accountLabel: "Bob" },
    });
  });

  test.each([
    {
      takeover: "an invite",
      enroll: async (service: AccessService, device: ProvenDeviceIdentity) => {
        const { token } = service.createInvitation(LOCAL_OWNER, {
          targetKind: "new_account",
          targetLabel: "Bob",
          targetPermissions: ACCESS_PERMISSION_PRESETS.collaborator,
        });
        await sayHello(service, device, { invite: token });
      },
    },
    {
      takeover: "the host password",
      enroll: async (service: AccessService, device: ProvenDeviceIdentity) => {
        await sayHello(service, device, { password: "secret-pass" });
      },
    },
    {
      takeover: "a policy change",
      enroll: async (service: AccessService, device: ProvenDeviceIdentity) => {
        const caller = { ...LOCAL_OWNER, transport: "direct" as const, provenDevice: device };
        service.setPolicy(caller, { mode: "protected" });
      },
    },
    {
      takeover: "password removal",
      enroll: async (service: AccessService, device: ProvenDeviceIdentity) => {
        service.prepareForPasswordRemoval({
          accountId: "owner",
          transport: "direct",
          provenDevice: device,
        });
      },
    },
  ])("$takeover taking over an expired key ends the old connections", async ({ enroll }) => {
    const { service, database } = await createExpiryHarness({ password: "secret-pass" });
    const alice = await admitNewAccount(service, "Alice", ACCESS_PERMISSION_PRESETS.collaborator);
    setExpiry(database, alice.credentialId, EARLIER);
    const events: AccessChangeEvent[] = [];
    service.subscribe((event) => events.push(event));

    await enroll(service, alice.provenDevice);

    expect(events).toContainEqual({
      kind: "credential_revoked",
      credentialId: alice.credentialId,
      accountId: alice.accountId,
    });
  });

  test("removing the password stores a new sign-in over an expired one", async () => {
    const harness = await createExpiryHarness({ password: "secret-pass" });
    const { service, database } = harness;
    const device = {
      alg: "ed25519" as const,
      publicKeyB64: makeDeviceKeyPair().publicKeyB64,
      label: "Phone",
      clientType: "browser",
    };
    const caller = { accountId: "owner", transport: "direct" as const, provenDevice: device };
    const saved = service.prepareForPasswordRemoval(caller);
    if (saved.kind !== "signed_in") throw new Error(`expected a sign-in, got ${saved.kind}`);
    setExpiry(database, saved.credentialId, EARLIER);

    // `stored` tells the host to take the sign-in back if the password removal fails.
    expect(service.prepareForPasswordRemoval(caller)).toMatchObject({
      kind: "signed_in",
      stored: true,
    });
    expect(storedCredential(database, device.publicKeyB64)?.expires_at).toBeNull();
  });

  test("migrates v3 access tables to v4, keeping sign-ins without an expiry and older daemons working", async () => {
    const dir = await createTempDir("paseo-access-v4-mig-", { cleanup: "manual" });
    cleanups.push(() => removeTempDir(dir));
    const file = path.join(dir, "paseo.db");
    const logger = pino({ level: "silent" });
    const v3Schema = { name: accessSchema.name, migrations: accessSchema.migrations.slice(0, 3) };
    const before = openDaemonDatabase({ path: file, modules: [v3Schema], logger });
    cleanups.push(() => before.close());
    before.write((sql) => {
      sql.run(
        "INSERT INTO device_credentials (id, account_id, alg, public_key_b64, label, client_type, created_at, last_used_at, revoked_at) VALUES ('cred_v3', 'owner', 'ed25519', 'key', 'Laptop', 'cli', ?, ?, NULL)",
        NOW,
        NOW,
      );
    });
    before.close();

    const upgraded = openDaemonDatabase({ path: file, modules: [accessSchema], logger });
    cleanups.push(() => upgraded.close());
    expect(storedCredential(upgraded, "key")).toEqual({ expires_at: null, last_used_at: NOW });
    upgraded.close();

    const downgraded = openDaemonDatabase({ path: file, modules: [v3Schema], logger });
    cleanups.push(() => downgraded.close());
    expect(storedCredential(downgraded, "key")).toEqual({ expires_at: null, last_used_at: NOW });
  });

  test("upserts external accounts atomically with ceiling, owner, revocation, and session eviction guards", async () => {
    const { service } = await createHarness({ password: "secret" });
    const events: AccessChangeEvent[] = [];
    service.subscribe((event) => events.push(event));

    const created = service.upsertExternalAccount(LOCAL_OWNER, {
      provider: "github",
      subject: "42",
      label: "Ada",
      permissions: ["workspace.read"],
      metadata: { team: "core" },
    });
    expect(created.created).toBe(true);
    expect(created.account.metadata).toEqual({ team: "core" });
    expect(events).toEqual([
      {
        kind: "account_created",
        accountId: created.account.id,
        actor: {
          accountId: LOCAL_OWNER.accountId,
          provenDevice: undefined,
          transport: LOCAL_OWNER.transport,
          sessionId: undefined,
        },
      },
      { kind: "accounts_changed" },
    ]);
    events.length = 0;

    const updated = service.upsertExternalAccount(LOCAL_OWNER, {
      provider: "github",
      subject: "42",
      label: "Ada Lovelace",
      permissions: ["workspace.read", "workspace.write"],
      metadata: { team: "platform" },
    });
    expect(updated.created).toBe(false);
    expect(updated.permissionsChanged).toBe(true);
    expect(updated.account.id).toBe(created.account.id);
    expect(updated.account.label).toBe("Ada Lovelace");
    expect(updated.account.metadata).toEqual({ team: "platform" });
    expect(events).toEqual([
      {
        kind: "account_updated",
        accountId: created.account.id,
        labelChanged: true,
        permissionsChanged: true,
        actor: {
          accountId: LOCAL_OWNER.accountId,
          provenDevice: undefined,
          transport: LOCAL_OWNER.transport,
          sessionId: undefined,
        },
      },
      { kind: "accounts_changed" },
    ]);
    events.length = 0;

    // Reordering identical permissions and repeating the existing label agree across both writers
    const reorderedUpdate = service.updateAccount(LOCAL_OWNER, {
      accountId: created.account.id,
      label: "Ada Lovelace",
      permissions: ["workspace.write", "workspace.read"],
    });
    expect(reorderedUpdate.permissionsChanged).toBe(false);
    const reorderedUpsert = service.upsertExternalAccount(LOCAL_OWNER, {
      provider: "github",
      subject: "42",
      label: "Ada Lovelace",
      permissions: ["workspace.read", "workspace.write"],
    });
    expect(reorderedUpsert.permissionsChanged).toBe(false);
    expect(events).toEqual([
      {
        kind: "account_updated",
        accountId: created.account.id,
        labelChanged: false,
        permissionsChanged: false,
        actor: {
          accountId: LOCAL_OWNER.accountId,
          provenDevice: undefined,
          transport: LOCAL_OWNER.transport,
          sessionId: undefined,
        },
      },
      { kind: "accounts_changed" },
      {
        kind: "account_updated",
        accountId: created.account.id,
        labelChanged: false,
        permissionsChanged: false,
        actor: {
          accountId: LOCAL_OWNER.accountId,
          provenDevice: undefined,
          transport: LOCAL_OWNER.transport,
          sessionId: undefined,
        },
      },
      { kind: "accounts_changed" },
    ]);
    events.length = 0;

    // Non-manager cannot upsert or evict
    const readerCaller = {
      accountId: created.account.id,
      permissions: ["workspace.read"] as const,
      transport: "direct" as const,
    };
    expect(() =>
      service.upsertExternalAccount(readerCaller, {
        provider: "github",
        subject: "99",
        label: "Other",
        permissions: ["workspace.read"],
      }),
    ).toThrowError(expect.objectContaining({ code: "permission_denied" }));
    expect(() => service.authorizeSessionEvict(readerCaller, [created.account.id])).toThrowError(
      expect.objectContaining({ code: "permission_denied" }),
    );

    // Manager ceiling, target parsing, and owner guard
    const manager = service.upsertExternalAccount(LOCAL_OWNER, {
      provider: "github",
      subject: "mgr",
      label: "Manager",
      permissions: ["access.manage", "workspace.read"],
    });
    const managerCaller = {
      accountId: manager.account.id,
      permissions: ["access.manage", "workspace.read"] as const,
      transport: "direct" as const,
    };
    expect(() =>
      service.upsertExternalAccount(managerCaller, {
        provider: "github",
        subject: "escalate",
        label: "Escalate",
        permissions: ["daemon.manage"],
      }),
    ).toThrowError(expect.objectContaining({ code: "permission_denied" }));
    expect(() => service.parseSessionEvictTarget({})).toThrowError(
      expect.objectContaining({ code: "invalid_input" }),
    );
    expect(() =>
      service.parseSessionEvictTarget({ sessionId: "s1", accountId: "acc_1" }),
    ).toThrowError(expect.objectContaining({ code: "invalid_input" }));
    expect(service.parseSessionEvictTarget({ accountId: "acc_1" })).toEqual({
      kind: "account",
      accountId: "acc_1",
    });
    expect(service.parseSessionEvictTarget({ sessionId: "s1" })).toEqual({
      kind: "session",
      sessionId: "s1",
    });
    expect(() => service.authorizeSessionEvict(managerCaller, ["owner"])).toThrowError(
      expect.objectContaining({ code: "permission_denied" }),
    );
    expect(() => service.authorizeSessionEvict(managerCaller, [created.account.id])).not.toThrow();

    // Revoked external account cannot silently reactivate unless allowReactivate is true
    await service.revokeAccount(LOCAL_OWNER, created.account.id);
    expect(() =>
      service.upsertExternalAccount(LOCAL_OWNER, {
        provider: "github",
        subject: "42",
        label: "Ada",
        permissions: ["workspace.read"],
      }),
    ).toThrowError(expect.objectContaining({ code: "account_revoked" }));

    const reactivated = service.upsertExternalAccount(LOCAL_OWNER, {
      provider: "github",
      subject: "42",
      label: "Ada Back",
      permissions: ["workspace.read"],
      allowReactivate: true,
    });
    expect(reactivated.account.id).toBe(created.account.id);
    expect(reactivated.account.label).toBe("Ada Back");
    expect(service.getAccountPermissions(created.account.id)).toEqual(["workspace.read"]);
  });

  test("resolveAccount strictly intersects live DB permissions with the session ceiling and respects revocation", async () => {
    const { service } = await createHarness();
    expect(service.resolveAccount("missing")).toBeNull();

    const { account } = service.upsertExternalAccount(LOCAL_OWNER, {
      provider: "github",
      subject: "ceiling-user",
      label: "Alice",
      permissions: ["workspace.read", "workspace.write"],
      metadata: { team: "ops" },
    });

    // Ceiling narrows permissions without widening them.
    expect(service.resolveAccount(account.id, ["workspace.read", "daemon.manage"])).toMatchObject({
      id: account.id,
      service: false,
      label: "Alice",
      permissions: ["workspace.read"],
      metadata: { team: "ops" },
    });

    // Live narrowing takes effect even when ceiling still contains the removed permission.
    service.updateAccount(LOCAL_OWNER, {
      accountId: account.id,
      permissions: ["workspace.read"],
    });
    expect(
      service.resolveAccount(account.id, ["workspace.read", "workspace.write"])?.permissions,
    ).toEqual(["workspace.read"]);

    // Revocation clears effective permissions even when a ceiling is supplied.
    await service.revokeAccount(LOCAL_OWNER, account.id);
    const revoked = service.resolveAccount(account.id, ["workspace.read", "workspace.write"]);
    expect(revoked?.revokedAt).not.toBeNull();
    expect(revoked?.permissions).toEqual([]);
  });

  test("AccessSession.promptAuthor skips service accounts", async () => {
    const { service } = await createHarness();
    const { AccessSession } = await import("./session.js");
    const { SessionDelivery } = await import("../session/owned-subscriptions/index.js");

    service.ensureServiceAccount({
      id: "plugin:helper",
      label: "helper",
      permissions: OWNER_PERMISSIONS,
      metadata: { pluginId: "helper" },
    });
    // Even after creating an invitation, a service account is not a human chat author.
    service.createInvitation(
      { accountId: "plugin:helper", permissions: OWNER_PERMISSIONS, transport: "local_ipc" },
      {
        targetKind: "new_account",
        targetLabel: "Guest",
        targetPermissions: ["workspace.read"],
      },
    );

    const delivery = new SessionDelivery(() => {});
    const serviceSession = new AccessSession({
      accessService: service,
      delivery,
      emit: () => {},
      caller: () => ({ accountId: "plugin:helper", permissions: OWNER_PERMISSIONS }),
      logger: pino({ level: "silent" }),
    });
    expect(serviceSession.promptAuthor()).toBeUndefined();

    const ownerSession = new AccessSession({
      accessService: service,
      delivery,
      emit: () => {},
      caller: () => ({ accountId: "owner", permissions: OWNER_PERMISSIONS }),
      logger: pino({ level: "silent" }),
    });
    expect(ownerSession.promptAuthor()).toMatchObject({ accountId: "owner", label: "Owner" });
  });
});
