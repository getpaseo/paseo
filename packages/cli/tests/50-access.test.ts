#!/usr/bin/env npx tsx

/**
 * `paseo access`: access control, invitations, accounts, devices, and revocation.
 *
 * Every step drives the built CLI against a real isolated daemon. The owner works through the
 * daemon's local socket (`--home`); a teammate works from their own home over TCP (`--host`),
 * pairs with a single-use invite and then reconnects with the Ed25519 key the CLI keeps for that
 * host. The offline half runs with the daemon stopped, so the commands edit `paseo.db` directly and
 * the next daemon start must see the result.
 */

import assert from "node:assert";
import { chmod, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMemoryDeviceKeyStore,
  generateDeviceKeypair,
  serializeDeviceKeypairJson,
} from "@getpaseo/client";
import { createFileDeviceKeyStore, createLeanHostClient } from "@getpaseo/client/node/lean";
import { connectToDaemon } from "../src/utils/client.js";
import { runLocalPaseo } from "./helpers/local-cli.ts";
import { getAvailablePort } from "./helpers/network.ts";
import { createTempDirs, startTestDaemon } from "./helpers/test-daemon.ts";

console.log("=== Access Commands ===\n");

type CliRun = Awaited<ReturnType<typeof runLocalPaseo>>;

function parseJson<T>(result: CliRun): T {
  assert.strictEqual(result.exitCode, 0, `exit ${result.exitCode}\n${result.stderr}`);
  return JSON.parse(result.stdout) as T;
}

function parseError(result: CliRun): { code: string; message: string; details?: unknown } {
  assert.notStrictEqual(result.exitCode, 0, `expected failure:\n${result.stdout}`);
  return JSON.parse(result.stderr).error;
}

interface PolicyView {
  mode: "open" | "protected";
  relayRequiresAuth: boolean;
  account: { id: string; service: boolean; label: string };
  offline: boolean;
}
interface InviteView {
  invitationId: string;
  token: string;
  expiresAt: string;
  links: { relay?: string; app?: string; direct?: string };
}
interface ListView {
  accounts: Array<{
    id: string;
    label: string;
    role: "owner" | "collaborator" | "service";
    service: boolean;
    devices: Array<{ id: string; label: string }>;
  }>;
  invitations: Array<{ id: string; target: string; expiresAt: string }>;
}
interface RevokeView {
  id: string;
  kind: "account" | "credential" | "invitation";
  revoked: boolean;
}

const teammateHome = await mkdtemp(join(tmpdir(), "paseo-access-teammate-"));
const caseyHome = await mkdtemp(join(tmpdir(), "paseo-access-casey-"));
const offlineDirs = await createTempDirs();
const offlineHome = offlineDirs.paseoHome;
const daemon = await startTestDaemon();
const owner = (...args: string[]) => runLocalPaseo(["access", ...args, "--home", daemon.paseoHome]);
const remote = (home: string, host: string, ...args: string[]) =>
  runLocalPaseo([...args, "--host", host], { PASEO_HOME: home });
const tcp = `tcp://127.0.0.1:${daemon.port}`;
let restartedDaemon: Awaited<ReturnType<typeof startTestDaemon>> | null = null;

try {
  {
    const home = await mkdtemp(join(tmpdir(), "paseo-invite-listeners-"));
    try {
      const daemonConfig = { listen: "127.0.0.1:6797,192.0.2.10:6797", relay: { enabled: false } };
      await writeFile(join(home, "config.json"), JSON.stringify({ daemon: daemonConfig }));
      const invite = parseJson<InviteView>(
        await runLocalPaseo([
          "access",
          "invite",
          "--add-device",
          "owner",
          "--home",
          home,
          "--json",
        ]),
      );
      assert.strictEqual(invite.links.direct, `tcp://192.0.2.10:6797?invite=${invite.token}`);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  }

  {
    console.log("Test 1: status reports an open daemon and the owner account");
    const status = parseJson<PolicyView>(await owner("status", "--json"));
    assert.strictEqual(status.mode, "open");
    assert.strictEqual(status.relayRequiresAuth, false);
    assert.strictEqual(status.account.id, "owner");
    assert.strictEqual(status.account.service, false);
    assert.strictEqual(status.offline, false);
    console.log("✓ status\n");
  }

  {
    console.log("Test 2: enable turns access control on and locks out unrecognised remote clients");
    const enabled = parseJson<PolicyView>(await owner("enable", "--json"));
    assert.strictEqual(enabled.mode, "protected");
    assert.strictEqual(enabled.relayRequiresAuth, true);
    const stranger = await remote(teammateHome, tcp, "ls", "--json");
    assert.strictEqual(parseError(stranger).code, "PAIRING_REQUIRED");
    console.log("✓ enable\n");
  }

  let alexAccountId = "";
  let alexCredentialId = "";
  let invite: InviteView;
  {
    console.log("Test 3: a collaborator invite is redeemed once, then the enrolled key reconnects");
    invite = parseJson<InviteView>(
      await owner("invite", "--account", "Alex", "--role", "collaborator", "--json"),
    );
    assert.match(invite.invitationId, /^inv_/);
    assert.ok(invite.token.length >= 20);
    assert.ok(Date.parse(invite.expiresAt) > Date.now());

    const paired = await remote(teammateHome, `${tcp}?invite=${invite.token}`, "ls", "--json");
    assert.strictEqual(paired.exitCode, 0, paired.stderr);

    const status = parseJson<PolicyView>(
      await remote(teammateHome, tcp, "access", "status", "--json"),
    );
    assert.strictEqual(status.account.label, "Alex");
    alexAccountId = status.account.id;
    assert.match(alexAccountId, /^acc_/);

    const replay = await remote(offlineHome, `${tcp}?invite=${invite.token}`, "ls", "--json");
    assert.strictEqual(parseError(replay).code, "INVITE_REJECTED", "an invite is single-use");
    console.log("✓ invite + redeem + reconnect\n");
  }

  {
    console.log("Test 4: a collaborator cannot administer access");
    const denied = await remote(teammateHome, tcp, "access", "disable", "--json");
    assert.strictEqual(parseError(denied).code, "ACCESS_DENIED");
    console.log("✓ collaborator denied\n");
  }

  {
    console.log("Test 5: ls shows accounts, devices, and pending invitations");
    const pending = parseJson<InviteView>(
      await owner("invite", "--add-device", "owner", "--expires", "10m", "--json"),
    );
    const msUntilExpiry = Date.parse(pending.expiresAt) - Date.now();
    assert.ok(msUntilExpiry > 9 * 60_000 && msUntilExpiry <= 10 * 60_000, `${msUntilExpiry}`);

    const list = parseJson<ListView>(await owner("ls", "--json"));
    const alex = list.accounts.find((account) => account.id === alexAccountId);
    assert.ok(alex, "Alex is listed");
    assert.strictEqual(alex.devices.length, 1);
    alexCredentialId = alex.devices[0]!.id;
    assert.match(alexCredentialId, /^cred_/);
    assert.ok(list.accounts.some((account) => account.id === "owner"));
    const humanAccounts = list.accounts.filter((account) => !account.service);
    assert.deepStrictEqual(
      humanAccounts.map((account) => account.id).sort(),
      [alexAccountId, "owner"].sort(),
    );
    const serviceAccounts = list.accounts.filter((account) => account.service);
    assert.ok(
      serviceAccounts.every((account) => account.id.startsWith("plugin:")),
      "Only plugin service accounts should appear alongside human accounts",
    );
    assert.deepStrictEqual(
      list.invitations.map((entry) => entry.id),
      [pending.invitationId],
    );
    assert.ok(!JSON.stringify(list).includes(pending.token), "ls never prints invite tokens");

    const human = await owner("ls");
    assert.strictEqual(human.exitCode, 0, human.stderr);
    assert.match(human.stdout, /ACCOUNT\s+NAME\s+ROLE\s+DEVICES/);
    assert.match(human.stdout, /^owner\s+Owner\s+owner\s/m);
    assert.match(human.stdout, /^acc_\w+\s+Alex\s+collaborator\s/m);
    assert.match(human.stdout, /inv_/);
    assert.strictEqual(alex.role, "collaborator");

    const revokedInvite = parseJson<RevokeView>(
      await owner("revoke", pending.invitationId, "--json"),
    );
    assert.deepStrictEqual(
      { kind: revokedInvite.kind, revoked: revokedInvite.revoked },
      { kind: "invitation", revoked: true },
    );
    console.log("✓ ls + revoke invitation\n");
  }

  {
    console.log("Test 6: revoke dispatches by id prefix and refuses bad targets");
    assert.strictEqual(
      parseError(await owner("revoke", "owner", "--json")).code,
      "CANNOT_REVOKE_OWNER",
    );
    assert.strictEqual(parseError(await owner("revoke", "bogus_1", "--json")).code, "INVALID_ID");
    console.log("✓ revoke validation\n");
  }

  {
    console.log("Test 7: revoking an account disconnects its live session and rejects reconnects");
    const alex = createLeanHostClient(tcp, {
      clientId: "access-test-alex",
      clientType: "cli",
      deviceKeyStore: createFileDeviceKeyStore({ paseoHome: teammateHome }),
      connectTimeoutMs: 10_000,
      reconnect: { enabled: false },
    });
    await alex.connect();
    const disconnected = new Promise<void>((resolve) => {
      alex.subscribeConnectionStatus((state) => {
        if (state.status === "disconnected" || state.status === "disposed") resolve();
      });
    });
    try {
      const revoked = parseJson<RevokeView>(await owner("revoke", alexAccountId, "--json"));
      assert.deepStrictEqual(
        { kind: revoked.kind, revoked: revoked.revoked },
        { kind: "account", revoked: true },
      );
      // The wait for the disconnect starts only once the revoke has been issued.
      let giveUp: NodeJS.Timeout | undefined;
      const gaveUp = new Promise<never>((_, reject) => {
        giveUp = setTimeout(
          () => reject(new Error("Alex stayed connected after revocation")),
          10_000,
        );
      });
      try {
        await Promise.race([disconnected, gaveUp]);
      } finally {
        clearTimeout(giveUp);
      }
    } finally {
      await alex.close();
    }

    const reconnect = await remote(teammateHome, tcp, "ls", "--json");
    assert.ok(
      ["ACCOUNT_REVOKED", "PAIRING_REQUIRED"].includes(parseError(reconnect).code),
      "a revoked account stays out",
    );
    console.log("✓ live revocation\n");
  }

  {
    console.log("Test 7b: a revoked device is told to pair again");
    const casey = parseJson<InviteView>(
      await owner("invite", "--account", "Casey", "--role", "collaborator", "--json"),
    );
    const paired = await remote(caseyHome, `${tcp}?invite=${casey.token}`, "ls", "--json");
    assert.strictEqual(paired.exitCode, 0, paired.stderr);
    const device = parseJson<ListView>(await owner("ls", "--json")).accounts.find(
      (account) => account.label === "Casey",
    )?.devices[0];
    assert.ok(device, "Casey enrolled one device");
    assert.strictEqual(
      parseJson<RevokeView>(await owner("revoke", device.id, "--json")).revoked,
      true,
    );
    const reconnect = await remote(caseyHome, tcp, "ls", "--json");
    assert.strictEqual(parseError(reconnect).code, "PAIRING_REQUIRED");
    console.log("✓ revoked device\n");
  }

  {
    console.log("Test 8: disable reopens direct connections and leaves the relay invite-only");
    const disabled = parseJson<PolicyView>(await owner("disable", "--json"));
    assert.strictEqual(disabled.mode, "open");
    assert.strictEqual(disabled.relayRequiresAuth, true);
    const stranger = await remote(offlineHome, tcp, "ls", "--json");
    assert.strictEqual(stranger.exitCode, 0, stranger.stderr);
    console.log("✓ disable\n");
  }

  {
    console.log("Test 9: with the daemon stopped, access edits paseo.db and the daemon sees it");
    const offline = (...args: string[]) =>
      runLocalPaseo(["access", ...args, "--home", offlineHome]);
    const status = parseJson<PolicyView>(await offline("status", "--json"));
    assert.strictEqual(status.offline, true);
    assert.strictEqual(status.mode, "open");

    const relayOnly = parseJson<PolicyView>(await offline("require-relay-invites", "--json"));
    assert.deepStrictEqual(
      { mode: relayOnly.mode, relayRequiresAuth: relayOnly.relayRequiresAuth },
      { mode: "open", relayRequiresAuth: true },
    );
    assert.strictEqual(parseJson<PolicyView>(await offline("enable", "--json")).mode, "protected");
    const bob = parseJson<InviteView>(
      await offline("invite", "--account", "Bob", "--role", "collaborator", "--json"),
    );
    const listed = parseJson<ListView>(await offline("ls", "--json"));
    assert.deepStrictEqual(
      listed.invitations.map((entry) => entry.id),
      [bob.invitationId],
    );

    // Bind outside loopback only after access control is enabled.
    const lan = Object.values(networkInterfaces())
      .flat()
      .find((entry) => entry?.family === "IPv4" && !entry.internal);
    const extra = lan && `${lan.address}:${await getAvailablePort(lan.address)}`;
    restartedDaemon = await startTestDaemon({
      ...offlineDirs,
      probeViaHome: true,
      env: extra ? { PASEO_LISTEN: `127.0.0.1:0,${extra}` } : {},
    });
    const offlineTcp = `tcp://127.0.0.1:${restartedDaemon.port}`;
    const online = (...args: string[]) => runLocalPaseo(["access", ...args, "--home", offlineHome]);
    assert.strictEqual(parseJson<PolicyView>(await online("status", "--json")).mode, "protected");

    if (extra) {
      const client = await connectToDaemon({ target: { kind: "instance", home: offlineHome } });
      try {
        const { extraListeners } = await client.getDaemonStatus({ includeProviders: false });
        assert.ok(
          extraListeners?.some(({ address, state }) => address === extra && state === "listening"),
          "the second listener must be bound before issuing an invite",
        );
      } finally {
        await client.close();
      }
      const liveInvite = parseJson<InviteView>(
        await online("invite", "--add-device", "owner", "--json"),
      );
      assert.strictEqual(liveInvite.links.direct, `tcp://${extra}?invite=${liveInvite.token}`);
      console.log("✓ running daemon invite uses the second listener");
    } else {
      console.log("Skipping second listener invite without a non-loopback IPv4 interface");
    }

    const bobHome = await mkdtemp(join(tmpdir(), "paseo-access-bob-"));
    const bobPaired = await remote(bobHome, `${offlineTcp}?invite=${bob.token}`, "ls", "--json");
    assert.strictEqual(bobPaired.exitCode, 0, bobPaired.stderr);
    const bobAccount = parseJson<ListView>(await online("ls", "--json")).accounts.find(
      (account) => account.label === "Bob",
    );
    assert.ok(bobAccount, "Bob enrolled through the offline-issued invite");

    const stopped = await runLocalPaseo(["daemon", "stop", "--home", offlineHome]);
    assert.strictEqual(stopped.exitCode, 0, stopped.stderr);

    const revoked = parseJson<RevokeView>(await offline("revoke", bobAccount.id, "--json"));
    assert.strictEqual(revoked.revoked, true);
    assert.strictEqual(parseJson<PolicyView>(await offline("disable", "--json")).mode, "open");

    restartedDaemon = await startTestDaemon({ ...offlineDirs, probeViaHome: true });
    assert.strictEqual(parseJson<PolicyView>(await online("status", "--json")).mode, "open");
    const afterRestart = parseJson<ListView>(await online("ls", "--json"));
    assert.ok(!afterRestart.accounts.some((account) => account.label === "Bob"));
    await rm(bobHome, { recursive: true, force: true });
    console.log("✓ offline status/enable/disable/require-relay-invites/invite/ls/revoke\n");
  }

  {
    console.log("Test 10: password-only remote CLI does not enroll an owner device key");
    const passwordCliHome = await mkdtemp(join(tmpdir(), "paseo-access-pw-cli-"));
    const ownerClient = await connectToDaemon({
      target: { kind: "instance", home: daemon.paseoHome },
    });
    try {
      assert.strictEqual(parseJson<PolicyView>(await owner("enable", "--json")).mode, "protected");
      const initialPassword = "owner pw initial";
      const rotatedPassword = "owner pw rotated";
      await ownerClient.setDaemonPassword({ password: initialPassword });
      const initialDevices = parseJson<ListView>(await owner("ls", "--json")).accounts.find(
        (account) => account.id === "owner",
      )?.devices;

      const envPasswordRun = await runLocalPaseo(["ls", "--host", tcp, "--json"], {
        PASEO_HOME: passwordCliHome,
        PASEO_PASSWORD: initialPassword,
      });
      assert.strictEqual(envPasswordRun.exitCode, 0, envPasswordRun.stderr);

      const queryPasswordRun = await runLocalPaseo(
        ["ls", "--host", `${tcp}?password=${encodeURIComponent(initialPassword)}`, "--json"],
        { PASEO_HOME: passwordCliHome },
      );
      assert.strictEqual(queryPasswordRun.exitCode, 0, queryPasswordRun.stderr);

      const keyFiles = (await readdir(passwordCliHome)).filter((name) =>
        name.startsWith("client-keypair"),
      );
      assert.deepStrictEqual(keyFiles, []);
      const devicesAfterPasswordCli = parseJson<ListView>(
        await owner("ls", "--json"),
      ).accounts.find((account) => account.id === "owner")?.devices;
      assert.deepStrictEqual(
        devicesAfterPasswordCli,
        initialDevices,
        "password-only remote CLI must not enroll a lasting owner device key",
      );

      await ownerClient.setDaemonPassword({ password: rotatedPassword });
      // Access control and the password are separate: turning one off leaves the other.
      assert.strictEqual(parseJson<PolicyView>(await owner("disable", "--json")).mode, "open");

      const withoutPasswordAfterRotate = await remote(passwordCliHome, tcp, "ls", "--json");
      assert.notStrictEqual(
        withoutPasswordAfterRotate.exitCode,
        0,
        "CLI must not silently authenticate with an enrolled device key after password-only use",
      );
      const stalePasswordAfterRotate = await runLocalPaseo(["ls", "--host", tcp, "--json"], {
        PASEO_HOME: passwordCliHome,
        PASEO_PASSWORD: initialPassword,
      });
      assert.strictEqual(parseError(stalePasswordAfterRotate).code, "AUTH_FAILED");

      // A password is a way back in, so a remote CLI with no device key can turn access control on.
      const passwordOnly = (...args: string[]) =>
        runLocalPaseo(["access", ...args, "--host", tcp], {
          PASEO_HOME: passwordCliHome,
          PASEO_PASSWORD: rotatedPassword,
        });
      for (const [command, mode] of [
        ["enable", "protected"],
        ["status", "protected"],
        ["disable", "open"],
        ["enable", "protected"],
      ]) {
        const view = parseJson<PolicyView>(await passwordOnly(command!, "--json"));
        assert.strictEqual(view.mode, mode, `remote ${command} with only the password`);
      }

      // Invite pairing from a separate CLI home DOES enroll a key and reconnects without the invite.
      const ownerInvite = parseJson<InviteView>(
        await owner("invite", "--add-device", "owner", "--json"),
      );
      const invitedCliHome = await mkdtemp(join(tmpdir(), "paseo-access-invited-cli-"));
      try {
        const invitePair = await remote(
          invitedCliHome,
          `${tcp}?invite=${ownerInvite.token}`,
          "ls",
          "--json",
        );
        assert.strictEqual(invitePair.exitCode, 0, invitePair.stderr);
        const reconnect = await remote(invitedCliHome, tcp, "access", "status", "--json");
        assert.strictEqual(reconnect.exitCode, 0, reconnect.stderr);
      } finally {
        await rm(invitedCliHome, { recursive: true, force: true });
      }

      const removed = await runLocalPaseo([
        "daemon",
        "set-password",
        "--remove",
        "--home",
        daemon.paseoHome,
      ]);
      assert.strictEqual(removed.exitCode, 0, removed.stderr);
      assert.match(removed.stdout, /Invite required: only invited accounts can connect\./);
    } finally {
      await ownerClient.setDaemonPassword({ password: null });
      assert.strictEqual(parseJson<PolicyView>(await owner("disable", "--json")).mode, "open");
      await ownerClient.close();
      await rm(passwordCliHome, { recursive: true, force: true });
    }
    console.log("✓ password-only remote CLI stays stateless while invite pairing enrolls\n");
  }

  const serverId = (await readFile(join(daemon.paseoHome, "server-id"), "utf8")).trim();
  const hostKey = (home: string) =>
    createFileDeviceKeyStore({ paseoHome: home }).perDaemon.getKeypair(serverId);
  const signedInAccount = async (home: string) =>
    parseJson<PolicyView>(await remote(home, tcp, "access", "status", "--json")).account;
  assert.strictEqual(parseJson<PolicyView>(await owner("enable", "--json")).mode, "protected");

  {
    console.log("Test 11: one home redeems a second account on a host it already uses");
    const home = await mkdtemp(join(tmpdir(), "paseo-access-two-accounts-"));
    const redeem = async (...target: string[]) => {
      const { token } = parseJson<InviteView>(await owner("invite", ...target, "--json"));
      const redeemed = await remote(home, `${tcp}?invite=${token}`, "ls", "--json");
      assert.strictEqual(redeemed.exitCode, 0, redeemed.stderr);
    };
    try {
      await redeem("--add-device", "owner");
      assert.strictEqual((await signedInAccount(home)).id, "owner");
      const ownerKey = await hostKey(home);

      await redeem("--account", "demo", "--role", "collaborator");
      assert.strictEqual((await signedInAccount(home)).label, "demo");
      assert.ok(ownerKey, "the owner login was saved for this host");
      assert.notStrictEqual((await hostKey(home))?.publicKeyB64, ownerKey.publicKeyB64);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    console.log("✓ second account on the same host\n");
  }

  {
    console.log("Test 12: a home with only the shared key file keeps signing in");
    const home = await mkdtemp(join(tmpdir(), "paseo-access-upgrade-"));
    const sharedKey = generateDeviceKeypair();
    const sharedKeyFile = join(home, "client-keypair.json");
    const sharedKeyContents = serializeDeviceKeypairJson(sharedKey);
    try {
      // Enroll the key the way an older CLI did, then leave only its one key file behind.
      const { token } = parseJson<InviteView>(
        await owner("invite", "--add-device", "owner", "--json"),
      );
      const olderCli = createLeanHostClient(`${tcp}?invite=${token}`, {
        clientId: "access-test-older-cli",
        clientType: "cli",
        deviceKeyStore: createMemoryDeviceKeyStore(sharedKey),
        connectTimeoutMs: 10_000,
        reconnect: { enabled: false },
      });
      await olderCli.connect();
      await olderCli.close();
      await writeFile(sharedKeyFile, sharedKeyContents, { mode: 0o600 });

      assert.strictEqual((await signedInAccount(home)).id, "owner");
      assert.strictEqual((await hostKey(home))?.publicKeyB64, sharedKey.publicKeyB64);
      assert.strictEqual(await readFile(sharedKeyFile, "utf8"), sharedKeyContents);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
    console.log("✓ upgrade keeps the shared key for rollback\n");
  }
  // Windows and root ignore a read-only directory.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    console.log("Test 13: an invite is left unused when its key cannot be saved");
    const home = await mkdtemp(join(tmpdir(), "paseo-access-readonly-"));
    const keyDirectory = join(home, "client-keypair.json.hosts");
    const newToken = async (...target: string[]) =>
      parseJson<InviteView>(await owner("invite", ...target, "--json")).token;
    const redeem = (token: string) => remote(home, `${tcp}?invite=${token}`, "ls", "--json");
    try {
      const first = await redeem(await newToken("--add-device", "owner"));
      assert.strictEqual(first.exitCode, 0, first.stderr);
      const token = await newToken("--account", "readonly", "--role", "collaborator");

      await chmod(keyDirectory, 0o500);
      assert.match(parseError(await redeem(token)).message, /Cannot save a device key/);
      assert.strictEqual((await signedInAccount(home)).id, "owner");

      await chmod(keyDirectory, 0o700);
      const retried = await redeem(token);
      assert.strictEqual(retried.exitCode, 0, retried.stderr);
      assert.strictEqual((await signedInAccount(home)).label, "readonly");
    } finally {
      await chmod(keyDirectory, 0o700);
      await rm(home, { recursive: true, force: true });
    }
    console.log("✓ unwritable key directory keeps the invite\n");
  }
} finally {
  await restartedDaemon?.stop();
  await daemon.stop();
  await rm(teammateHome, { recursive: true, force: true });
  await rm(caseyHome, { recursive: true, force: true });
  await rm(offlineHome, { recursive: true, force: true });
  await rm(offlineDirs.workDir, { recursive: true, force: true });
}

console.log("=== Access Command Tests Passed ===");
