import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  createDeviceKey,
  ROUTES,
  type Connection,
  type Credentials,
  type Route,
} from "./test-utils/admission-client.js";
import {
  createAdmissionHosts,
  describePolicy,
  hashPassword,
  PASSWORD,
  PASSWORD_HASH,
  signedIn,
  type PasswordSource,
  type RunningHost,
  type SeededHost,
  type StoredAccess,
} from "./test-utils/admission-host.js";

/**
 * What a change to the password or access control does to sessions that are already connected.
 * A test tagged `[T2]` to `[T7]` pins behavior that access-decouple task changes on purpose.
 */

const OPEN = "open";
const PASSWORD_NEEDED = "closed 4401 Password required";
const PASSWORD_WRONG = "closed 4401 Incorrect password";
const SIGN_IN_NEEDED = "closed 4401 Authentication required";
const AUTH_REQUIRED = `refused auth_required [device_auth, invite], ${SIGN_IN_NEEDED}`;
const NEW_PASSWORD = "rotated-password";
const REMOVAL_REFUSED =
  "Password not removed: this device signs in with the password alone. Removing it, even on the host machine, would lock this device out. If your Paseo app is out of date, update it, reconnect, then remove the password.";

const hosts = createAdmissionHosts();

afterEach(() => hosts.stopAll());
afterAll(() => hosts.dispose());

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

describe("password changes", () => {
  test("setting one on an open host disconnects clients that have no device key [T5]", async () => {
    const host = await hosts.start("off", "none");
    const sessions = await connectAll(host, {
      "no key, direct": ["direct", {}],
      "no key, relay": ["relay", {}],
      "Owner device": ["relay", { key: host.seed.devices.owner }],
      "Teammate device": ["direct", { key: host.seed.devices.teammate }],
      "local socket": ["socket", {}],
    });

    await (await host.operator()).setDaemonPassword({ password: PASSWORD });

    expect(await statuses(sessions)).toEqual({
      "no key, direct": PASSWORD_NEEDED,
      "no key, relay": PASSWORD_NEEDED,
      // T5: stored access is off, so these keys are ignored and no longer keep a session.
      "Owner device": OPEN,
      "Teammate device": OPEN,
      "local socket": OPEN,
    });
  });

  test("changing one keeps every session and key that came from the old password [T3]", async () => {
    const host = await hosts.start("off", "config.json");
    // The Nightly app since #14501 signs in once like this, then discards the password.
    const mintedKey = createDeviceKey();
    const sessions = await connectAll(host, {
      "Stable, direct": ["direct", { password: PASSWORD }],
      "Stable, relay": ["relay", { password: PASSWORD }],
      "Nightly first sign-in": ["direct", { password: PASSWORD, key: mintedKey }],
      "Owner device": ["relay", { key: host.seed.devices.owner }],
      "local socket": ["socket", {}],
    });

    await (await host.operator()).setDaemonPassword({ password: NEW_PASSWORD });

    expect({
      ...(await statuses(sessions)),
      "old password again": await host.admissionOutcome("direct", { password: PASSWORD }),
      "new password": await host.admissionOutcome("direct", { password: NEW_PASSWORD }),
      "old password's key": await host.admissionOutcome("relay", { key: mintedKey }),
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
    const host = await hosts.start("off", "config.json");
    const mintedKey = createDeviceKey();
    const sessions = await connectAll(host, {
      "Stable, direct": ["direct", { password: PASSWORD }],
      "Nightly first sign-in": ["relay", { password: PASSWORD, key: mintedKey }],
    });

    await (await host.operator()).setDaemonPassword({ password: null });

    expect({
      ...(await statuses(sessions)),
      "no credential": await host.admissionOutcome("direct", {}),
      "saved password": await host.admissionOutcome("direct", { password: PASSWORD }),
      "minted key": await host.admissionOutcome("direct", { key: mintedKey }),
    }).toEqual({
      "Stable, direct": SIGN_IN_NEEDED,
      "Nightly first sign-in": OPEN,
      // T2: with no password and access never turned on, this host is open again.
      "no credential": AUTH_REQUIRED,
      "saved password": "closed 4401 Authentication failed",
      "minted key": "owner + device credential",
    });
  });

  test("a remote Stable client cannot remove it, because nothing else would let it back in", async () => {
    const host = await hosts.start("off", "config.json");
    const stable = await host.connect("relay", { password: PASSWORD });

    const response = await stable.request({
      type: "daemon.auth.password.set.request",
      password: null,
      currentPassword: PASSWORD,
    });

    expect(response).toMatchObject({
      type: "rpc_error",
      payload: { code: "would_lock_out_caller", error: REMOVAL_REFUSED },
    });
    expect({
      "its session": await stable.status(),
      "next connection": await host.admissionOutcome("relay", { password: PASSWORD }),
    }).toEqual({
      "its session": OPEN,
      "next connection": "owner",
    });
  });

  test("a remote client that sets one has its unenrolled device key stored [T2]", async () => {
    const host = await hosts.start("off", "none");
    const key = createDeviceKey();
    const caller = await host.connect("direct", { key });
    expect(caller.outcome).toBe("owner");

    await caller.request({ type: "daemon.auth.password.set.request", password: PASSWORD });

    expect({
      caller: await caller.status(),
      "its key alone": await host.admissionOutcome("direct", { key }),
    }).toEqual({ caller: OPEN, "its key alone": "owner + device credential" });
  });

  test("adding or changing one by config reload disconnects like the RPC does", async () => {
    const host = await hosts.start("off", "none");
    const before = await connectAll(host, {
      "no key": ["direct", {}],
      "Owner device": ["relay", { key: host.seed.devices.owner }],
    });

    await host.reloadConfigPassword(PASSWORD_HASH);
    const added = await statuses(before);
    const stable = await host.connect("direct", { password: PASSWORD });
    await host.reloadConfigPassword(hashPassword(NEW_PASSWORD));

    expect({
      added,
      changed: await stable.status(),
      "new password": await host.admissionOutcome("direct", { password: NEW_PASSWORD }),
    }).toEqual({
      added: { "no key": PASSWORD_NEEDED, "Owner device": OPEN },
      changed: PASSWORD_WRONG,
      "new password": "owner",
    });
  });

  test("setting one on an invite-only host lets Stable clients in (the bridge)", async () => {
    const host = await hosts.start("everywhere", "none");
    const before = await host.admissionOutcome("relay", {});

    await (await host.operator()).setDaemonPassword({ password: PASSWORD });

    expect([before, await host.admissionOutcome("relay", { password: PASSWORD })]).toEqual([
      AUTH_REQUIRED,
      "owner",
    ]);
  });
});

describe("removing the password", () => {
  const ADDED = { passwordConfigured: true };
  const REMOVED = { passwordConfigured: false };
  const REFUSED = { refused: "would_lock_out_caller" };

  async function setPassword(caller: Connection, input: Record<string, unknown>) {
    const response = await caller.request({ type: "daemon.auth.password.set.request", ...input });
    return response.type === "rpc_error" ? { refused: response.payload?.code } : response.payload;
  }
  const add = (caller: Connection) => setPassword(caller, { password: PASSWORD });
  const remove = (caller: Connection) =>
    setPassword(caller, { password: null, currentPassword: PASSWORD });

  test("ends every other session that the password alone admitted", async () => {
    const host = await hosts.start("off", "config.json");
    const sessions = await connectAll(host, {
      caller: ["relay", { key: host.seed.devices.owner }],
      "Stable, direct": ["direct", { password: PASSWORD }],
      "Stable, relay": ["relay", { password: PASSWORD }],
      "Nightly first sign-in": ["direct", { password: PASSWORD, key: createDeviceKey() }],
      "Teammate device": ["direct", { key: host.seed.devices.teammate }],
      "local socket": ["socket", {}],
    });

    expect(await remove(sessions.caller)).toMatchObject({
      ...REMOVED,
      disconnectedSessionCount: 2,
    });

    expect(await statuses(sessions)).toEqual({
      caller: OPEN,
      "Stable, direct": SIGN_IN_NEEDED,
      "Stable, relay": SIGN_IN_NEEDED,
      "Nightly first sign-in": OPEN,
      "Teammate device": OPEN,
      "local socket": OPEN,
    });
  });

  test("is refused from a direct client that sends the password on the upgrade", async () => {
    const host = await hosts.start("off", "config.json");
    const stable = await host.connect("direct", { password: PASSWORD });

    expect(await remove(stable)).toEqual(REFUSED);
    expect(await host.admissionOutcome("direct", { password: PASSWORD })).toBe("owner");
  });

  test("is refused from the keyless client that set it", async () => {
    const host = await hosts.start("off", "none");
    const setter = await host.connect("relay");
    expect(await add(setter)).toMatchObject(ADDED);

    expect(await remove(setter)).toEqual(REFUSED);
    expect(await setter.status()).toBe(OPEN);
  });

  test("is refused when that client asks before its own set has finished", async () => {
    const host = await hosts.start("off", "none");
    const setter = await host.connect("relay");

    const [added, removed] = await Promise.all([add(setter), remove(setter)]);

    expect(added).toMatchObject(ADDED);
    expect(removed).toEqual(REFUSED);
    expect(await host.admissionOutcome("relay", { password: PASSWORD })).toBe("owner");
  });

  test("is allowed from the client with a device key that set it", async () => {
    const host = await hosts.start("off", "none");
    const key = createDeviceKey();
    const setter = await host.connect("relay", { key });
    expect(await add(setter)).toMatchObject(ADDED);

    expect(await remove(setter)).toMatchObject(REMOVED);
    expect(await host.admissionOutcome("relay", { key })).toBe("owner + device credential");
  });

  test("is allowed from a password sign-in that enrolled a device key", async () => {
    const host = await hosts.start("off", "config.json");
    const key = createDeviceKey();
    const nightly = await host.connect("direct", { password: PASSWORD, key });

    expect(await remove(nightly)).toMatchObject(REMOVED);
    expect(await host.admissionOutcome("direct", { key })).toBe("owner + device credential");
  });

  test("by config reload ends the same sessions", async () => {
    const host = await hosts.start("off", "config.json");
    const sessions = await connectAll(host, {
      "Stable, direct": ["direct", { password: PASSWORD }],
      "Owner device": ["relay", { key: host.seed.devices.owner }],
    });

    await host.reloadConfigPassword(null);

    expect(await statuses(sessions)).toEqual({
      "Stable, direct": SIGN_IN_NEEDED,
      "Owner device": OPEN,
    });
  });
});

describe("access control changes", () => {
  test("turning it on disconnects uncredentialed sessions in its scope [T5] [T5b]", async () => {
    const host = await hosts.start("off", "none");
    const operator = await host.operator();
    const sessions = await connectAll(host, {
      "no key, direct": ["direct", {}],
      "no key, relay": ["relay", {}],
      "Owner device": ["relay", { key: host.seed.devices.owner }],
      "Teammate device": ["direct", { key: host.seed.devices.teammate }],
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
    // T5b: "off" leaves the relay requirement behind.
    expect(off).toBe("relay only");
    // T5: turning access off suspends invited devices.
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
    const host = await hosts.start("off", row.password);
    const operator = await host.operator();

    await expect(operator.setAccessPolicy({ mode: "open" })).rejects.toThrow(row.refusal);
    expect(describePolicy((await operator.getAccessStatus()).policy)).toBe("everywhere");
  });

  test("a remote client with no device key cannot turn it on", async () => {
    const host = await hosts.start("off", "none");
    const caller = await host.connect("direct");

    const response = await caller.request({
      type: "access.policy.set.request",
      mode: "protected",
    });

    expect(response.type).toBe("rpc_error");
    expect(describePolicy((await (await host.operator()).getAccessStatus()).policy)).toBe("off");
  });
});

describe("turning the relay requirement off [T7]", () => {
  async function unsignedOutcomes(host: RunningHost) {
    return {
      socket: await host.admissionOutcome("socket", {}),
      direct: await host.admissionOutcome("direct", {}),
      relay: await host.admissionOutcome("relay", {}),
    };
  }

  /** The policy the daemon answered with, or why it refused. */
  async function setPolicy(caller: Connection, change: Record<string, unknown>): Promise<string> {
    const response = await caller.request({ type: "access.policy.set.request", ...change });
    if (response.type === "rpc_error") {
      return `${response.payload?.code}: ${response.payload?.error}`;
    }
    return describePolicy(response.payload?.policy as Parameters<typeof describePolicy>[0]);
  }
  const relax = (caller: Connection) => setPolicy(caller, { relayRequiresAuth: false });

  function connectOwner(host: SeededHost, route: Route): Promise<Connection> {
    return host.connect(route, route === "socket" ? {} : { key: host.seed.devices.owner });
  }

  test.each(ROUTES)(
    "an Owner does it over %s, and no session ends until it is turned on again",
    async (route) => {
      const host = await hosts.start("relay only", "none");
      const owner = await connectOwner(host, route);
      const sessions = await connectAll(host, {
        "no key, direct": ["direct", {}],
        "Owner device": ["relay", { key: host.seed.devices.owner }],
        "Teammate device": ["relay", { key: host.seed.devices.teammate }],
        "local socket": ["socket", {}],
      });
      const before = await host.admissionOutcome("relay", {});

      const answer = await relax(owner);
      const unsigned = await host.connect("relay");
      const whileOff = {
        ...(await statuses(sessions)),
        caller: await owner.status(),
        "unsigned relay": unsigned.outcome,
      };
      const answerOn = await setPolicy(owner, { relayRequiresAuth: true });

      expect([before, answer, answerOn]).toEqual([AUTH_REQUIRED, "off", "relay only"]);
      expect(whileOff).toEqual({
        "no key, direct": OPEN,
        "Owner device": OPEN,
        "Teammate device": OPEN,
        "local socket": OPEN,
        caller: OPEN,
        "unsigned relay": "owner",
      });
      expect({
        ...(await statuses(sessions)),
        caller: await owner.status(),
        "unsigned relay": await unsigned.status(),
        "next unsigned relay": await host.admissionOutcome("relay", {}),
      }).toEqual({
        "no key, direct": OPEN,
        "Owner device": OPEN,
        "Teammate device": OPEN,
        "local socket": OPEN,
        caller: OPEN,
        "unsigned relay": SIGN_IN_NEEDED,
        "next unsigned relay": AUTH_REQUIRED,
      });
    },
  );

  const OWNERS = { socket: "owner", direct: "owner", relay: "owner" };
  const RELAY_CLOSED = { socket: "owner", direct: "owner", relay: AUTH_REQUIRED };
  const REMOTE_CLOSED = { socket: "owner", direct: AUTH_REQUIRED, relay: AUTH_REQUIRED };
  const PASSWORD_ASKED = "refused password_required [password], closed 4401 Password required";
  const PASSWORD_HOST = { socket: "owner", direct: PASSWORD_ASKED, relay: PASSWORD_ASKED };
  const BECAUSE = "invalid_input: Relay sign-in cannot be turned off while";
  const CONFIG_PASSWORD = `${BECAUSE} a host password is set`;
  const ENV_PASSWORD = `${BECAUSE} PASEO_PASSWORD is set`;

  interface Row {
    stored: StoredAccess;
    password: PasswordSource;
    answer: string;
    before: Record<Route, string>;
    after: Record<Route, string>;
    /** What a restart without the password finds. */
    keeps: StoredAccess;
  }

  const ROWS: Row[] = [
    { stored: "off", password: "none", answer: "off", before: OWNERS, after: OWNERS, keeps: "off" },
    {
      stored: "relay only",
      password: "none",
      answer: "off",
      before: RELAY_CLOSED,
      after: OWNERS,
      keeps: "off",
    },
    {
      stored: "everywhere",
      password: "none",
      answer: `${BECAUSE} access control is on`,
      before: REMOTE_CLOSED,
      after: REMOTE_CLOSED,
      keeps: "everywhere",
    },
    // A config.json password turns access control on at boot, whatever was stored.
    {
      stored: "off",
      password: "config.json",
      answer: CONFIG_PASSWORD,
      before: PASSWORD_HOST,
      after: PASSWORD_HOST,
      keeps: "everywhere",
    },
    {
      stored: "relay only",
      password: "config.json",
      answer: CONFIG_PASSWORD,
      before: PASSWORD_HOST,
      after: PASSWORD_HOST,
      keeps: "everywhere",
    },
    {
      stored: "everywhere",
      password: "config.json",
      answer: CONFIG_PASSWORD,
      before: PASSWORD_HOST,
      after: PASSWORD_HOST,
      keeps: "everywhere",
    },
    {
      stored: "off",
      password: "PASEO_PASSWORD",
      answer: ENV_PASSWORD,
      before: PASSWORD_HOST,
      after: PASSWORD_HOST,
      keeps: "off",
    },
    {
      stored: "relay only",
      password: "PASEO_PASSWORD",
      answer: ENV_PASSWORD,
      before: PASSWORD_HOST,
      after: PASSWORD_HOST,
      keeps: "relay only",
    },
    {
      stored: "everywhere",
      password: "PASEO_PASSWORD",
      answer: ENV_PASSWORD,
      before: PASSWORD_HOST,
      after: PASSWORD_HOST,
      keeps: "everywhere",
    },
  ];

  test.each(ROWS)(
    "password from $password, stored access $stored: every transport gets the same answer",
    async ({ stored, password, answer, before, after, keeps }) => {
      const host = await hosts.start(stored, password);
      const admittedBefore = await unsignedOutcomes(host);
      const answers: Partial<Record<Route, string>> = {};
      for (const route of ROUTES) {
        answers[route] = await relax(await connectOwner(host, route));
      }
      const admittedAfter = await unsignedOutcomes(host);
      const restarted = await hosts.restart(host, "none");
      const kept = describePolicy((await (await restarted.operator()).getAccessStatus()).policy);

      expect({ admittedBefore, answers, admittedAfter, kept }).toEqual({
        admittedBefore: before,
        answers: { socket: answer, direct: answer, relay: answer },
        admittedAfter: after,
        kept: keeps,
      });
    },
  );

  test("access control and the relay requirement can be turned off in one change", async () => {
    const host = await hosts.start("everywhere", "none");

    const answer = await setPolicy(await connectOwner(host, "relay"), {
      mode: "open",
      relayRequiresAuth: false,
    });

    expect([answer, await host.admissionOutcome("relay", {})]).toEqual(["off", "owner"]);
  });

  test("it is refused in a change that turns access control on", async () => {
    const host = await hosts.start("off", "none");

    const answer = await setPolicy(await connectOwner(host, "relay"), {
      mode: "protected",
      relayRequiresAuth: false,
    });

    expect([answer, await host.admissionOutcome("direct", {})]).toEqual([
      `${BECAUSE} access control is on`,
      "owner",
    ]);
  });

  test("a Collaborator or read-only device is refused it over either network transport", async () => {
    const host = await hosts.start("relay only", "none");
    const invitation = await (
      await host.operator()
    ).createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Reader",
      targetPermissions: ["daemon.read", "workspace.read"],
    });
    const readerKey = createDeviceKey();
    await host.admissionOutcome("direct", { key: readerKey, invite: invitation.token });
    const devices = { Collaborator: host.seed.devices.teammate, "read-only": readerKey };

    const answers: Record<string, string> = {};
    for (const [account, key] of Object.entries(devices)) {
      for (const route of ["direct", "relay"] as const) {
        answers[`${account}, ${route}`] = await relax(await host.connect(route, { key }));
      }
    }

    const denied = "access_denied: Session is not authorized for access.policy.set.request";
    expect(answers).toEqual({
      "Collaborator, direct": denied,
      "Collaborator, relay": denied,
      "read-only, direct": denied,
      "read-only, relay": denied,
    });
    expect(await host.admissionOutcome("relay", {})).toBe(AUTH_REQUIRED);
  });

  test("the host says it supports it", async () => {
    const host = await hosts.start("off", "none");

    const operator = await host.operator();

    expect(operator.getLastServerInfoMessage()?.features?.relayAuthReversible).toBe(true);
  });
});

describe("revocation", () => {
  test("revoking a device, then another account, disconnects only the sessions of each", async () => {
    const host = await hosts.start("everywhere", "none");
    const operator = await host.operator();
    const second = createDeviceKey();
    const sessions = await connectAll(host, {
      "Teammate, direct": ["direct", { key: host.seed.devices.teammate }],
      "Teammate, relay": ["relay", { key: host.seed.devices.teammate }],
      Invitee: ["direct", { key: second, invite: host.seed.invitations.direct }],
      "Owner device": ["relay", { key: host.seed.devices.owner }],
    });
    await operator.revokeAccessCredential(host.seed.teammate.credentialId);
    const deviceRevoked = await statuses(sessions);
    const revokedKey = await host.admissionOutcome("direct", { key: host.seed.devices.teammate });
    await operator.revokeAccessAccount(signedIn(sessions.Invitee).accountId);
    const accountRevoked = await statuses(sessions);
    const revokedAccountKey = await host.admissionOutcome("direct", { key: second });

    expect(deviceRevoked).toEqual({
      "Teammate, direct": "closed 4401 Credential revoked",
      "Teammate, relay": "closed 4401 Credential revoked",
      Invitee: OPEN,
      "Owner device": OPEN,
    });
    expect(accountRevoked.Invitee).toBe("closed 4401 Account revoked");
    expect(accountRevoked["Owner device"]).toBe(OPEN);
    expect([revokedKey, revokedAccountKey]).toEqual([
      "refused credential_revoked [device_auth, invite], closed 4401 Device access revoked",
      "refused account_revoked [device_auth, invite], closed 4401 Account revoked",
    ]);
  });
});
