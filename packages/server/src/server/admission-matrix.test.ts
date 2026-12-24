import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadConfig } from "./config.js";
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
  writeConfigPassword,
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
// Off the relay a password also travels on the upgrade, which is refused before the hello is read.
const INCORRECT_PASSWORD_ON_UPGRADE = "closed 4401 Incorrect password";
const INCORRECT_PASSWORD_ON_HELLO =
  "refused incorrect_password [password], closed 4401 Incorrect password";
const UNWANTED_BEARER_ON_UPGRADE = "closed 4401 Authentication failed";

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
  "Invitation: new device": (seed, route) => ({
    key: createDeviceKey(),
    invite: seed.invitations[route],
  }),
} satisfies Record<string, Client>;

/** One outcome for both network transports, or `[direct, relay]` where they differ. */
type NetworkOutcome = string | [direct: string, relay: string];
type Profile = Record<keyof typeof CLIENTS, NetworkOutcome>;

// Every password host admits alike: the stored setting is overridden while a password exists.
const PASSWORD_HOST: Profile = {
  "Stable: no password": PASSWORD_REQUIRED,
  "Stable: right password": OWNER,
  "Stable: wrong password": [INCORRECT_PASSWORD_ON_UPGRADE, INCORRECT_PASSWORD_ON_HELLO],
  // A Nightly since #14501 now discards its password and keeps the key. It must keep getting one:
  // without a credential it retries with the key alone, and this host refuses an unknown key.
  "Nightly first sign-in: right password, new key": OWNER_DEVICE,
  "Nightly before #14501: saved password, its key": OWNER_DEVICE,
  // T3: a valid key is refused because of the stale password beside it.
  "Nightly before #14501: stale password, its key": [
    INCORRECT_PASSWORD_ON_UPGRADE,
    INCORRECT_PASSWORD_ON_HELLO,
  ],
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
  // T5: with stored access off (after T2), an invitation is no longer redeemed.
  "Invitation: new device": INVITEE_DEVICE,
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
  // T5: an invitation is no longer redeemed with access off.
  "Invitation: new device": INVITEE_DEVICE,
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
  "Invitation: new device": INVITEE_DEVICE,
};

// A client that still holds a password, on a host that has none, is refused off the relay even with a
// valid key, because of the password on the upgrade.
const PROTECTED_HOST: Profile = {
  "Stable: no password": AUTH_REQUIRED,
  "Stable: right password": [UNWANTED_BEARER_ON_UPGRADE, AUTH_REQUIRED],
  "Stable: wrong password": [UNWANTED_BEARER_ON_UPGRADE, AUTH_REQUIRED],
  "Nightly first sign-in: right password, new key": [UNWANTED_BEARER_ON_UPGRADE, AUTH_REQUIRED],
  "Nightly before #14501: saved password, its key": [UNWANTED_BEARER_ON_UPGRADE, OWNER_DEVICE],
  "Nightly before #14501: stale password, its key": [UNWANTED_BEARER_ON_UPGRADE, OWNER_DEVICE],
  "Key only: Owner device": OWNER_DEVICE,
  "Key only: Teammate device": TEAMMATE_DEVICE,
  "Key only: unknown device": AUTH_REQUIRED,
  "Key only: revoked device": DEVICE_REVOKED,
  "Right password, Teammate key": [UNWANTED_BEARER_ON_UPGRADE, TEAMMATE_DEVICE],
  "Right password, revoked key": [UNWANTED_BEARER_ON_UPGRADE, DEVICE_REVOKED],
  "Invitation: new device": INVITEE_DEVICE,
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

async function admit(host: SeededHost, route: Route, credentials: Credentials): Promise<string> {
  const connection = await host.connect(route, credentials);
  connection.close();
  return connection.outcome;
}

async function observeAdmissions(host: SeededHost) {
  const network: Record<string, NetworkOutcome> = {};
  const socket: Record<string, string> = {};
  for (const [name, client] of Object.entries(CLIENTS)) {
    const outcomes = {} as Record<Route, string>;
    for (const route of ROUTES) {
      outcomes[route] = await admit(host, route, client(host.seed, route));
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
    let managedByEnv: boolean | undefined;
    const host = await hosts.start("off", (paseoHome) => {
      writeConfigPassword(paseoHome, PASSWORD_HASH);
      const { auth } = loadConfig(paseoHome, { env: { PASEO_PASSWORD: "environment-password" } });
      managedByEnv = auth?.managedByEnv;
      return auth;
    });

    expect({
      managedByEnv,
      environment: await admit(host, "direct", { password: "environment-password" }),
      file: await admit(host, "direct", { password: PASSWORD }),
    }).toEqual({
      managedByEnv: true,
      environment: OWNER,
      file: INCORRECT_PASSWORD_ON_UPGRADE,
    });
  });
});
