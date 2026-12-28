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
 * A device whose saved sign-in an Owner removed, by signing the device out or removing its account,
 * brings nothing: its rows match the ones for a new key.
 */

const OWNER = "owner";
const OWNER_DEVICE = "owner + device credential";
const TEAMMATE_DEVICE = "Teammate collaborator + device credential";
const INVITEE_DEVICE = "Invitee collaborator + device credential";
const PASSWORD_REQUIRED = "refused password_required [password], closed 4401 Password required";
const AUTH_REQUIRED =
  "refused auth_required [device_auth, invite], closed 4401 Authentication required";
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
  "Key only: removed sign-in": (seed, route) => ({ key: seed.devices.revoked[route] }),
  "Key only: removed account": (seed, route) => ({ key: seed.devices.revokedAccount[route] }),
  "Right password, Teammate key": (seed) => ({ password: PASSWORD, key: seed.devices.teammate }),
  "Right password, removed sign-in": (seed, route) => ({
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
  "Current: right password, removed sign-in": (seed, route) => ({
    password: PASSWORD,
    key: seed.devices.revokedForKeptPassword[route],
    keepsHostPassword: true,
  }),
  "Invitation: new device": (seed, route) => ({
    key: createDeviceKey(),
    invite: seed.invitations[route],
  }),
  "Invitation: removed sign-in": (seed, route) => ({
    key: seed.devices.revokedForInvitation[route],
    invite: seed.invitationsForRemovedSignIn[route],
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
  "Wrong password, removed sign-in": (seed, route) => ({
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
  "Key only: Owner device": OWNER_DEVICE,
  "Key only: Teammate device": TEAMMATE_DEVICE,
  "Key only: unknown device": PASSWORD_REQUIRED,
  "Key only: removed sign-in": PASSWORD_REQUIRED,
  "Key only: removed account": PASSWORD_REQUIRED,
  "Right password, Teammate key": TEAMMATE_DEVICE,
  // The device was a Teammate's: nothing of that account comes back.
  "Right password, removed sign-in": OWNER_DEVICE,
  // It sends the password again next time, so nothing is stored for it.
  "Current: right password, new key": OWNER,
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, removed sign-in": OWNER,
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation: removed sign-in": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, removed sign-in": INCORRECT_PASSWORD,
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
  "Nightly before #14501: saved password, its key": OWNER_DEVICE,
  "Nightly before #14501: stale password, its key": OWNER_DEVICE,
  "Key only: Owner device": OWNER_DEVICE,
  "Key only: Teammate device": TEAMMATE_DEVICE,
  "Key only: unknown device": OWNER,
  "Key only: removed sign-in": OWNER,
  "Key only: removed account": OWNER,
  "Right password, Teammate key": TEAMMATE_DEVICE,
  "Right password, removed sign-in": OWNER,
  "Current: right password, new key": OWNER,
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, removed sign-in": OWNER,
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation: removed sign-in": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, removed sign-in": OWNER,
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
  "Key only: removed sign-in": [OWNER, AUTH_REQUIRED],
  "Key only: removed account": [OWNER, AUTH_REQUIRED],
  "Right password, Teammate key": TEAMMATE_DEVICE,
  "Right password, removed sign-in": [OWNER, AUTH_REQUIRED],
  "Current: right password, new key": [OWNER, AUTH_REQUIRED],
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, removed sign-in": [OWNER, AUTH_REQUIRED],
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation: removed sign-in": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, removed sign-in": [OWNER, AUTH_REQUIRED],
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
  "Key only: removed sign-in": AUTH_REQUIRED,
  "Key only: removed account": AUTH_REQUIRED,
  "Right password, Teammate key": TEAMMATE_DEVICE,
  "Right password, removed sign-in": AUTH_REQUIRED,
  "Current: right password, new key": AUTH_REQUIRED,
  "Current: right password, Teammate key": TEAMMATE_DEVICE,
  "Current: right password, removed sign-in": AUTH_REQUIRED,
  "Invitation: new device": INVITEE_DEVICE,
  "Invitation: removed sign-in": INVITEE_DEVICE,
  "Invitation beside a wrong password": INVITEE_DEVICE,
  "Wrong password, Teammate key": TEAMMATE_DEVICE,
  "Wrong password, removed sign-in": AUTH_REQUIRED,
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
