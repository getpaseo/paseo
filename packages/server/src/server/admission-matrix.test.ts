import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  createDeviceKey,
  ROUTES,
  type Credentials,
  type Route,
} from "./test-utils/admission-client.js";
import {
  createAdmissionHosts,
  PASSWORD,
  PASSWORD_HASH,
  type PasswordSource,
  type SeededHome,
  type SeededHost,
  type StoredAccess,
} from "./test-utils/admission-host.js";

/**
 * Who the daemon admits today, per host, client generation, and transport.
 *
 * These tables pin current behavior, including behavior the access-decouple tasks call wrong. A row
 * marked `T2` to `T5b` is one that task changes on purpose; change the expectation in that task's PR.
 *
 * `T5` makes the daemon ignore device keys while access control is off: the connection is then judged
 * as if it carried none.
 */

const OWNER = "owner";
const OWNER_DEVICE = "owner + device credential";
const TEAMMATE_DEVICE = "Teammate collaborator + device credential";
const INVITEE_DEVICE = "Invitee collaborator + device credential";
const PASSWORD_REQUIRED = "refused password_required [password], closed 4401 Password required";
const AUTH_REQUIRED =
  "refused auth_required [device_auth, invite], closed 4401 Authentication required";
const DEVICE_REVOKED =
  "refused credential_revoked [device_auth, invite], closed 4401 Device access revoked";
const DEVICE_REVOKED_ON_PASSWORD_HOST =
  "refused credential_revoked [password, device_auth, invite], closed 4401 Device access revoked";
const INCORRECT_PASSWORD = "refused incorrect_password [password], closed 4401 Incorrect password";

type Client = (seed: SeededHome, route: Route) => Credentials;

const CLIENTS = {
  "Stable: no password": () => ({}),
  "Stable: right password": () => ({ password: PASSWORD }),
  "Stable: wrong password": () => ({ password: "wrong-password" }),
  "Nightly first sign-in: right password, new key": () => ({
    password: PASSWORD,
    key: createDeviceKey(),
  }),
  "Nightly before #14501: saved password, its key": (seed) => ({
    password: PASSWORD,
    key: seed.devices.owner,
  }),
  "Nightly before #14501: stale password, its key": (seed) => ({
    password: "stale-password",
    key: seed.devices.owner,
  }),
  "Key only: Owner device": (seed) => ({ key: seed.devices.owner }),
  "Key only: Teammate device": (seed) => ({ key: seed.devices.teammate }),
  "Key only: unknown device": () => ({ key: createDeviceKey() }),
  "Key only: revoked device": (seed, route) => ({ key: seed.devices.revoked[route] }),
  "Right password, Teammate key": (seed) => ({ password: PASSWORD, key: seed.devices.teammate }),
  "Right password, revoked key": (seed, route) => ({
    password: PASSWORD,
    key: seed.devices.revokedForPasswordSignIn[route],
  }),
  // Apps and the SDK from #14807 on keep the password, and say so.
  "Current: right password, new key": () => ({
    password: PASSWORD,
    key: createDeviceKey(),
    keepsHostPassword: true,
  }),
  "Current: right password, Teammate key": (seed) => ({
    password: PASSWORD,
    key: seed.devices.teammate,
    keepsHostPassword: true,
  }),
  "Current: right password, revoked key": (seed, route) => ({
    password: PASSWORD,
    key: seed.devices.revokedForKeptPassword[route],
    keepsHostPassword: true,
  }),
  "Invitation: new device": (seed, route) => ({
    key: createDeviceKey(),
    invite: seed.invitations[route],
  }),
  "Invitation beside a wrong password": (seed, route) => ({
    password: "wrong-password",
    key: createDeviceKey(),
    invite: seed.invitationsBesideWrongPassword[route],
  }),
  "Wrong password, Teammate key": (seed) => ({
    password: "wrong-password",
    key: seed.devices.teammate,
  }),
  "Wrong password, revoked key": (seed, route) => ({
    password: "wrong-password",
    key: seed.devices.revoked[route],
  }),
  // The rows below send a password as the socket opens, which the relay cannot carry.
  "Right password on the upgrade only, no key": () => ({ upgradePassword: PASSWORD }),
  "Right password on the upgrade only, new key": () => ({
    upgradePassword: PASSWORD,
    key: createDeviceKey(),
  }),
  "Right password on the upgrade only, Teammate key": (seed) => ({
    upgradePassword: PASSWORD,
    key: seed.devices.teammate,
  }),
  "Wrong password on the upgrade only, Teammate key": (seed) => ({
    upgradePassword: "wrong-password",
    key: seed.devices.teammate,
  }),
  "Right password on the upgrade, wrong in hello": () => ({
    upgradePassword: PASSWORD,
    password: "wrong-password",
  }),
} satisfies Record<string, Client>;

/** One outcome for both network transports, or `[direct, relay]` where they differ. */
type NetworkOutcome = string | [direct: string, relay: string];
type Profile = Record<keyof typeof CLIENTS, NetworkOutcome>;

// Every password host admits alike: the stored setting is overridden while a password exists.
const PASSWORD_HOST: Profile = {
  "Stable: no password": PASSWORD_REQUIRED,
  "Stable: right password": OWNER,
  "Stable: wrong password": INCORRECT_PASSWORD,
  // A Nightly since #14501 now discards its password and keeps the key. It must keep getting one:
  // without a credential it retries with the key alone, and this host refuses an unknown key.
  "Nightly first sign-in: right password, new key": OWNER_DEVICE,
  "Nightly before #14501: saved password, its key": OWNER_DEVICE,
  "Nightly before #14501: stale password, its key": OWNER_DEVICE,
  // T5: with stored access off (after T2), this key is ignored and the password is asked for.
  "Key only: Owner device": OWNER_DEVICE,
  // T5: same.
  "Key only: Teammate device": TEAMMATE_DEVICE,
  "Key only: unknown device": PASSWORD_REQUIRED,
  // T5: with stored access off (after T2), the key is ignored, so this asks for the password.
  "Key only: revoked device": DEVICE_REVOKED_ON_PASSWORD_HOST,
  // T5: with stored access off (after T2), the key is ignored and the password alone makes an Owner.
  "Right password, Teammate key": TEAMMATE_DEVICE,
  // T3: the password restores a revoked Teammate device, as the Owner.
  "Right password, revoked key": OWNER_DEVICE,
  // It sends the password again next time, so nothing is stored for it.
  "Current: right password, new key": OWNER,
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, revoked key": OWNER,
  // T5: with stored access off (after T2), an invitation is no longer redeemed.
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, revoked key": INCORRECT_PASSWORD,
  // A password sent only as the socket opens never enrols a key.
  "Right password on the upgrade only, no key": [OWNER, PASSWORD_REQUIRED],
  "Right password on the upgrade only, new key": [OWNER, PASSWORD_REQUIRED],
  "Right password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Wrong password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Right password on the upgrade, wrong in hello": [OWNER, INCORRECT_PASSWORD],
};

const OPEN_HOST: Profile = {
  "Stable: no password": OWNER,
  "Stable: right password": OWNER,
  "Stable: wrong password": OWNER,
  // No credential: a Nightly since #14501 reads this as an open host and reconnects without the
  // password, which is the "unknown device" row.
  "Nightly first sign-in: right password, new key": OWNER,
  // T5: the host is open with access off, so every key below is ignored and connects as the Owner.
  "Nightly before #14501: saved password, its key": OWNER_DEVICE,
  "Nightly before #14501: stale password, its key": OWNER_DEVICE,
  "Key only: Owner device": OWNER_DEVICE,
  "Key only: Teammate device": TEAMMATE_DEVICE,
  "Key only: unknown device": OWNER,
  // T5: a revoked key is ignored too, instead of refused.
  "Key only: revoked device": DEVICE_REVOKED,
  // T5: the Teammate key is ignored.
  "Right password, Teammate key": TEAMMATE_DEVICE,
  // T5: ignored, not refused.
  "Right password, revoked key": DEVICE_REVOKED,
  "Current: right password, new key": OWNER,
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, revoked key": DEVICE_REVOKED,
  // T5: an invitation is no longer redeemed with access off.
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, revoked key": DEVICE_REVOKED,
  "Right password on the upgrade only, no key": OWNER,
  "Right password on the upgrade only, new key": OWNER,
  "Right password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Wrong password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Right password on the upgrade, wrong in hello": OWNER,
};

const RELAY_ONLY_HOST: Profile = {
  "Stable: no password": [OWNER, AUTH_REQUIRED],
  "Stable: right password": [OWNER, AUTH_REQUIRED],
  "Stable: wrong password": [OWNER, AUTH_REQUIRED],
  "Nightly first sign-in: right password, new key": [OWNER, AUTH_REQUIRED],
  "Nightly before #14501: saved password, its key": OWNER_DEVICE,
  "Nightly before #14501: stale password, its key": OWNER_DEVICE,
  "Key only: Owner device": OWNER_DEVICE,
  "Key only: Teammate device": TEAMMATE_DEVICE,
  "Key only: unknown device": [OWNER, AUTH_REQUIRED],
  "Key only: revoked device": DEVICE_REVOKED,
  "Right password, Teammate key": TEAMMATE_DEVICE,
  "Right password, revoked key": DEVICE_REVOKED,
  "Current: right password, new key": [OWNER, AUTH_REQUIRED],
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, revoked key": DEVICE_REVOKED,
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, revoked key": DEVICE_REVOKED,
  "Right password on the upgrade only, no key": [OWNER, AUTH_REQUIRED],
  "Right password on the upgrade only, new key": [OWNER, AUTH_REQUIRED],
  "Right password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Wrong password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Right password on the upgrade, wrong in hello": [OWNER, AUTH_REQUIRED],
};

// A client that still holds a password, on a host that has none, is judged as if it sent none.
const PROTECTED_HOST: Profile = {
  "Stable: no password": AUTH_REQUIRED,
  "Stable: right password": AUTH_REQUIRED,
  "Stable: wrong password": AUTH_REQUIRED,
  "Nightly first sign-in: right password, new key": AUTH_REQUIRED,
  "Nightly before #14501: saved password, its key": OWNER_DEVICE,
  "Nightly before #14501: stale password, its key": OWNER_DEVICE,
  "Key only: Owner device": OWNER_DEVICE,
  "Key only: Teammate device": TEAMMATE_DEVICE,
  "Key only: unknown device": AUTH_REQUIRED,
  "Key only: revoked device": DEVICE_REVOKED,
  "Right password, Teammate key": TEAMMATE_DEVICE,
  "Right password, revoked key": DEVICE_REVOKED,
  "Current: right password, new key": AUTH_REQUIRED,
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, revoked key": DEVICE_REVOKED,
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, revoked key": DEVICE_REVOKED,
  "Right password on the upgrade only, no key": AUTH_REQUIRED,
  "Right password on the upgrade only, new key": AUTH_REQUIRED,
  "Right password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Wrong password on the upgrade only, Teammate key": TEAMMATE_DEVICE,
  "Right password on the upgrade, wrong in hello": AUTH_REQUIRED,
};

/** GET /api/status with no bearer, the right password, and a wrong one. */
type HttpProfile = [none: number, right: number, wrong: number];

const PASSWORD_HOST_HTTP: HttpProfile = [401, 200, 401];

const PASSWORDLESS: Record<StoredAccess, { websocket: Profile; http: HttpProfile }> = {
  off: { websocket: OPEN_HOST, http: [200, 200, 200] },
  // Remote HTTP stays open when only the relay requires sign-in.
  "relay only": { websocket: RELAY_ONLY_HOST, http: [200, 200, 200] },
  everywhere: { websocket: PROTECTED_HOST, http: [401, 401, 401] },
};

const STORED: readonly StoredAccess[] = ["off", "relay only", "everywhere"];
const SOURCES: readonly PasswordSource[] = ["none", "config.json", "PASEO_PASSWORD"];
const HOSTS = SOURCES.flatMap((password) => STORED.map((stored) => ({ password, stored })));

const hosts = createAdmissionHosts();

afterAll(() => hosts.dispose());

async function observeAdmissions(host: SeededHost) {
  const network: Record<string, NetworkOutcome> = {};
  const socket: Record<string, string> = {};
  for (const [name, client] of Object.entries(CLIENTS)) {
    const outcomes = {} as Record<Route, string>;
    for (const route of ROUTES) {
      outcomes[route] = await host.admissionOutcome(route, client(host.seed, route));
    }
    socket[name] = outcomes.socket;
    network[name] =
      outcomes.direct === outcomes.relay ? outcomes.direct : [outcomes.direct, outcomes.relay];
  }
  return { network, socket };
}

describe.each(HOSTS)("password from $password, stored access $stored", ({ password, stored }) => {
  const expected =
    password === "none"
      ? PASSWORDLESS[stored]
      : { websocket: PASSWORD_HOST, http: PASSWORD_HOST_HTTP };
  let host: SeededHost;

  beforeAll(async () => {
    host = await hosts.start(stored, password);
  });

  afterAll(() => hosts.stopAll());

  test("admits each client generation", async () => {
    const observed = await observeAdmissions(host);

    expect(observed.network).toEqual(expected.websocket);
    // The local socket is the Owner whatever the client sends: desktop built-in daemon, local CLI.
    expect(observed.socket).toEqual(
      Object.fromEntries(Object.keys(CLIENTS).map((name) => [name, OWNER])),
    );
  });

  test("admits remote and local-socket HTTP", async () => {
    expect([
      await host.httpStatus("direct"),
      await host.httpStatus("direct", PASSWORD),
      await host.httpStatus("direct", "wrong-password"),
    ]).toEqual(expected.http);
    expect(await host.httpStatus("socket")).toBe(200);
  });
});

describe("PASEO_PASSWORD beside a config.json password (Docker)", () => {
  test("only the environment password signs in, and it is reported as env-managed", async () => {
    const { host, managedByEnv } = await hosts.startFromPasswordInputs("off", {
      configFileHash: PASSWORD_HASH,
      environmentPassword: "environment-password",
    });

    expect({
      managedByEnv,
      environment: await host.admissionOutcome("direct", { password: "environment-password" }),
      file: await host.admissionOutcome("direct", { password: PASSWORD }),
    }).toEqual({
      managedByEnv: true,
      environment: OWNER,
      file: INCORRECT_PASSWORD,
    });
  });
});
