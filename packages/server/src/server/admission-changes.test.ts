import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, test } from "vitest";
import { loadPersistedConfig, savePersistedConfig } from "./persisted-config.js";
import {
  createDeviceKey,
  type Connection,
  type Credentials,
  type Route,
} from "./test-utils/admission-client.js";
import {
  copyHome,
  describePolicy,
  PASSWORD,
  PASSWORD_HASH,
  passwordAuth,
  removeHome,
  seedHome,
  startHost,
  type PasswordSource,
  type RunningHost,
  type SeededHome,
  type StoredAccess,
} from "./test-utils/admission-host.js";

/**
 * What a change to the password or access control does to sessions that are already connected.
 * A test tagged `[T2]` to `[T5b]` pins behavior that access-decouple task changes on purpose.
 */

const OPEN = "open";
const PASSWORD_NEEDED = "closed 4401 Password required";
const PASSWORD_WRONG = "closed 4401 Incorrect password";
const SIGN_IN_NEEDED = "closed 4401 Authentication required";
const AUTH_REQUIRED = `refused auth_required [device_auth, invite], ${SIGN_IN_NEEDED}`;
const NEW_PASSWORD = "rotated-password";

const seeds = new Map<StoredAccess, SeededHome>();
const running: Array<{ host: RunningHost; homeRoot: string }> = [];

beforeAll(async () => {
  for (const stored of ["off", "everywhere"] as const) {
    seeds.set(stored, await seedHome(stored));
  }
});

afterEach(async () => {
  for (const { host, homeRoot } of running.splice(0)) {
    await host.stop();
    await removeHome(homeRoot);
  }
});

afterAll(async () => {
  for (const seed of seeds.values()) {
    await removeHome(seed.homeRoot);
  }
});

async function start(options: { password: PasswordSource; stored?: StoredAccess }) {
  const seed = seeds.get(options.stored ?? "off")!;
  const homeRoot = await copyHome(seed);
  const host = await startHost(homeRoot, passwordAuth(options.password));
  running.push({ host, homeRoot });
  return { host, seed, paseoHome: path.join(homeRoot, ".paseo") };
}

async function connectAll<Name extends string>(
  host: RunningHost,
  clients: Record<Name, [Route, Credentials]>,
): Promise<Record<Name, Connection>> {
  const connections = {} as Record<Name, Connection>;
  for (const [name, [route, credentials]] of Object.entries(clients) as Array<
    [Name, [Route, Credentials]]
  >) {
    connections[name] = await host.connect(route, credentials);
  }
  return connections;
}

async function statuses(connections: Record<string, Connection>): Promise<Record<string, string>> {
  const entries = await Promise.all(
    Object.entries(connections).map(async ([name, c]) => [name, await c.status()] as const),
  );
  return Object.fromEntries(entries);
}

async function outcome(host: RunningHost, route: Route, credentials: Credentials) {
  const connection = await host.connect(route, credentials);
  connection.close();
  return connection.outcome;
}

async function writeConfigPassword(paseoHome: string, password: string) {
  const config = loadPersistedConfig(paseoHome);
  savePersistedConfig(paseoHome, {
    ...config,
    // A reload applies the whole file, so it must keep the relay on as the harness started it.
    daemon: { ...config.daemon, auth: { password }, relay: { enabled: true } },
  });
}

describe("password changes", () => {
  test("setting one on an open host disconnects clients that have no device key [T5]", async () => {
    const { host, seed } = await start({ password: "none" });
    const sessions = await connectAll(host, {
      "no key, direct": ["direct", {}],
      "no key, relay": ["relay", {}],
      "Owner device": ["relay", { key: seed.devices.owner }],
      "Teammate device": ["direct", { key: seed.devices.teammate }],
      "local socket": ["socket", {}],
    });

    await (await host.operator()).setDaemonPassword({ password: PASSWORD });

    expect(await statuses(sessions)).toEqual({
      "no key, direct": PASSWORD_NEEDED,
      "no key, relay": PASSWORD_NEEDED,
      // T5: stored access is off, so these invited devices are refused after the decoupling.
      "Owner device": OPEN,
      "Teammate device": OPEN,
      "local socket": OPEN,
    });
  });

  test("changing one keeps every session and key that came from the old password [T3]", async () => {
    const { host, seed } = await start({ password: "config.json" });
    // The Nightly app since #14501 signs in once like this, then discards the password.
    const mintedKey = createDeviceKey();
    const sessions = await connectAll(host, {
      "Stable, direct": ["direct", { password: PASSWORD }],
      "Stable, relay": ["relay", { password: PASSWORD }],
      "Nightly first sign-in": ["direct", { password: PASSWORD, key: mintedKey }],
      "Owner device": ["relay", { key: seed.devices.owner }],
      "local socket": ["socket", {}],
    });

    await (await host.operator()).setDaemonPassword({ password: NEW_PASSWORD });

    expect({
      ...(await statuses(sessions)),
      "old password again": await outcome(host, "direct", { password: PASSWORD }),
      "new password": await outcome(host, "direct", { password: NEW_PASSWORD }),
      "old password's key": await outcome(host, "relay", { key: mintedKey }),
    }).toEqual({
      "Stable, direct": PASSWORD_WRONG,
      "Stable, relay": PASSWORD_WRONG,
      // T3: rotation signs out the key minted from the old password.
      "Nightly first sign-in": OPEN,
      "Owner device": OPEN,
      "local socket": OPEN,
      "old password again": PASSWORD_WRONG,
      "new password": "owner",
      "old password's key": "owner + device credential",
    });
  });

  test("removing one on a host that had it at boot leaves access on everywhere [T2]", async () => {
    const { host } = await start({ password: "config.json" });
    const mintedKey = createDeviceKey();
    const sessions = await connectAll(host, {
      "Stable, direct": ["direct", { password: PASSWORD }],
      "Nightly first sign-in": ["relay", { password: PASSWORD, key: mintedKey }],
    });

    await (await host.operator()).setDaemonPassword({ password: null });

    expect({
      ...(await statuses(sessions)),
      "no credential": await outcome(host, "direct", {}),
      "saved password": await outcome(host, "direct", { password: PASSWORD }),
      "minted key": await outcome(host, "direct", { key: mintedKey }),
    }).toEqual({
      "Stable, direct": OPEN,
      "Nightly first sign-in": OPEN,
      // T2: with no password and access never turned on, this host is open again.
      "no credential": AUTH_REQUIRED,
      "saved password": "closed 4401 Authentication failed",
      "minted key": "owner + device credential",
    });
  });

  test("a remote Stable client that removes it cannot sign back in [T2]", async () => {
    const { host } = await start({ password: "config.json" });
    const stable = await host.connect("relay", { password: PASSWORD });

    const response = await stable.request({
      type: "daemon.auth.password.set.request",
      password: null,
      currentPassword: PASSWORD,
    });

    expect(response.payload).toMatchObject({ passwordConfigured: false });
    expect({
      "its session": await stable.status(),
      "next connection": await outcome(host, "relay", {}),
    }).toEqual({
      "its session": OPEN,
      "next connection": AUTH_REQUIRED,
    });
  });

  test("a remote client that sets one has its unenrolled device key stored [T2]", async () => {
    const { host } = await start({ password: "none" });
    const key = createDeviceKey();
    const caller = await host.connect("direct", { key });
    expect(caller.outcome).toBe("owner");

    await caller.request({ type: "daemon.auth.password.set.request", password: PASSWORD });

    expect({
      caller: await caller.status(),
      "its key alone": await outcome(host, "direct", { key }),
    }).toEqual({ caller: OPEN, "its key alone": "owner + device credential" });
  });

  test("adding or changing one by config reload disconnects like the RPC does", async () => {
    const { host, seed, paseoHome } = await start({ password: "none" });
    const operator = await host.operator();
    const before = await connectAll(host, {
      "no key": ["direct", {}],
      "Owner device": ["relay", { key: seed.devices.owner }],
    });

    await writeConfigPassword(paseoHome, PASSWORD_HASH);
    await operator.reloadDaemonConfig();
    const added = await statuses(before);
    const stable = await host.connect("direct", { password: PASSWORD });
    // Any other valid hash; a different one is what makes it a change.
    await writeConfigPassword(
      paseoHome,
      PASSWORD_HASH.replace(/.$/, (c) => (c === "a" ? "b" : "a")),
    );
    await operator.reloadDaemonConfig();

    expect({ added, changed: await stable.status() }).toEqual({
      added: { "no key": PASSWORD_NEEDED, "Owner device": OPEN },
      changed: PASSWORD_WRONG,
    });
  });

  test("setting one on an invite-only host lets Stable clients in (the bridge)", async () => {
    const { host } = await start({ password: "none", stored: "everywhere" });
    const before = await outcome(host, "relay", {});

    await (await host.operator()).setDaemonPassword({ password: PASSWORD });

    expect([before, await outcome(host, "relay", { password: PASSWORD })]).toEqual([
      AUTH_REQUIRED,
      "owner",
    ]);
  });
});

describe("access control changes", () => {
  test("turning it on disconnects uncredentialed sessions in its scope [T5] [T5b]", async () => {
    const { host, seed } = await start({ password: "none" });
    const operator = await host.operator();
    const sessions = await connectAll(host, {
      "no key, direct": ["direct", {}],
      "no key, relay": ["relay", {}],
      "Owner device": ["relay", { key: seed.devices.owner }],
      "Teammate device": ["direct", { key: seed.devices.teammate }],
    });

    await operator.setAccessPolicy({ relayRequiresAuth: true });
    const relayOnly = await statuses(sessions);
    await operator.setAccessPolicy({ mode: "protected" });
    const everywhere = await statuses(sessions);
    const off = describePolicy((await operator.setAccessPolicy({ mode: "open" })).policy);
    const afterOff = await statuses(sessions);

    expect(relayOnly).toEqual({
      "no key, direct": OPEN,
      "no key, relay": SIGN_IN_NEEDED,
      "Owner device": OPEN,
      "Teammate device": OPEN,
    });
    expect(everywhere).toEqual({
      "no key, direct": SIGN_IN_NEEDED,
      "no key, relay": SIGN_IN_NEEDED,
      "Owner device": OPEN,
      "Teammate device": OPEN,
    });
    // T5b: "off" leaves the relay requirement behind, and nothing can clear it.
    expect(off).toBe("relay only");
    await expect(operator.setAccessPolicy({ relayRequiresAuth: false })).rejects.toThrow(
      "Invite-only relay cannot be turned off",
    );
    // T5: turning access off disconnects invited devices.
    expect([afterOff["Owner device"], afterOff["Teammate device"]]).toEqual([OPEN, OPEN]);
  });

  test.each([
    {
      password: "config.json" as const,
      refusal: "Remove the daemon password before disabling access control",
    },
    {
      password: "PASEO_PASSWORD" as const,
      refusal: "Access control cannot be disabled while PASEO_PASSWORD is set",
    },
  ])("it cannot be turned off with a password from $password [T2]", async (row) => {
    const { host } = await start({ password: row.password });
    const operator = await host.operator();

    await expect(operator.setAccessPolicy({ mode: "open" })).rejects.toThrow(row.refusal);
    expect(describePolicy((await operator.getAccessStatus()).policy)).toBe("everywhere");
  });

  test("a remote client with no device key cannot turn it on", async () => {
    const { host } = await start({ password: "none" });
    const caller = await host.connect("direct");

    const response = await caller.request({
      type: "access.policy.set.request",
      mode: "protected",
    });

    expect(response.type).toBe("rpc_error");
    expect(describePolicy((await (await host.operator()).getAccessStatus()).policy)).toBe("off");
  });
});

describe("revocation", () => {
  test("revoking a device, then its account, disconnects only those sessions", async () => {
    const { host, seed } = await start({ password: "none", stored: "everywhere" });
    const operator = await host.operator();
    const second = createDeviceKey();
    const sessions = await connectAll(host, {
      "Teammate, direct": ["direct", { key: seed.devices.teammate }],
      "Teammate, relay": ["relay", { key: seed.devices.teammate }],
      "Teammate's invitee": ["direct", { key: second, invite: seed.invitations.direct }],
      "Owner device": ["relay", { key: seed.devices.owner }],
    });
    const teammate = sessions["Teammate, direct"];

    await operator.revokeAccessCredential(teammate.credentialId!);
    const deviceRevoked = await statuses(sessions);
    const revokedKey = await outcome(host, "direct", { key: seed.devices.teammate });
    await operator.revokeAccessAccount(sessions["Teammate's invitee"].accountId!);
    const accountRevoked = await statuses(sessions);
    const revokedAccountKey = await outcome(host, "direct", { key: second });

    expect(deviceRevoked).toEqual({
      "Teammate, direct": "closed 4401 Credential revoked",
      "Teammate, relay": "closed 4401 Credential revoked",
      "Teammate's invitee": OPEN,
      "Owner device": OPEN,
    });
    expect(accountRevoked["Teammate's invitee"]).toBe("closed 4401 Account revoked");
    expect(accountRevoked["Owner device"]).toBe(OPEN);
    expect([revokedKey, revokedAccountKey]).toEqual([
      "refused credential_revoked [device_auth, invite], closed 4401 Device access revoked",
      "refused account_revoked [device_auth, invite], closed 4401 Account revoked",
    ]);
  });
});
