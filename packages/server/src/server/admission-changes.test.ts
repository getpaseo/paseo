import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  createDeviceKey,
  type Connection,
  type Credentials,
  type DeviceKey,
  type Route,
} from "./test-utils/admission-client.js";
import {
  createAdmissionHosts,
  createCountingPassword,
  describePolicy,
  hashPassword,
  PASSWORD,
  PASSWORD_HASH,
  signedIn,
  type RunningHost,
  type SeededHost,
} from "./test-utils/admission-host.js";
import type { DaemonClient } from "./test-utils/daemon-client.js";

/**
 * What a change to the password or access control does to sessions that are already connected.
 * A test tagged `[T2]` to `[T5b]` pins behavior that access-decouple task changes on purpose.
 */

const OPEN = "open";
const PASSWORD_NEEDED = "closed 4401 Password required";
const PASSWORD_WRONG = "closed 4401 Incorrect password";
const SIGN_IN_NEEDED = "closed 4401 Authentication required";
const AUTH_REQUIRED = `refused auth_required [device_auth, invite], ${SIGN_IN_NEEDED}`;
const PASSWORD_REFUSED = `refused password_required [password], ${PASSWORD_NEEDED}`;
const NEW_PASSWORD = "rotated-password";
const REMOVAL_REFUSED =
  "Host password not removed: this device signs in with the host password alone. Removing it, even on the host machine, would lock this device out. If your Paseo app is out of date, update it, reconnect, then remove the host password.";

const hosts = createAdmissionHosts();

/** Every saved sign-in the host holds for a device key, removed ones included. */
async function savedSignInsOf(operator: DaemonClient, key: DeviceKey): Promise<string[]> {
  const { accounts } = await operator.listAccessAccounts();
  return accounts
    .flatMap((account) => account.credentials ?? [])
    .filter((credential) => credential.publicKeyB64 === key.publicKeyB64)
    .map((credential) => credential.id);
}

/** Identifies an Owner connection's own session ID via the host's connected-clients API. */
async function sessionIdOf(connection: Connection): Promise<string> {
  const response = await connection.request({
    type: "daemon.clients.list.request",
    includeInternal: true,
  });
  const sessions = response.payload?.sessions as
    | Array<{ sessionId: string; isCurrentSession: boolean }>
    | undefined;
  const self = sessions?.find((session) => session.isCurrentSession);
  if (!self) {
    throw new Error(`Expected current session in daemon.clients.list.response`);
  }
  return self.sessionId;
}

/** How the host reports a connected session to an Owner opening the Devices or access sheets. */
async function reportedStandingOf(
  operator: DaemonClient,
  target: { sessionId: string } | { credentialId: string },
) {
  const { sessions } = await operator.listConnectedClients({ includeInternal: true });
  const match =
    "sessionId" in target
      ? sessions.find((session) => session.sessionId === target.sessionId)
      : sessions.find((session) => session.credentialId === target.credentialId);
  if (!match) return null;
  return { authMethod: match.authMethod, credentialId: match.credentialId ?? null };
}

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
  test("setting one on an open host disconnects the devices that brought nothing", async () => {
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
      // Both signed in with saved sign-ins, which work whether access control is on or off.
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
      "old password again": `refused incorrect_password [password], ${PASSWORD_WRONG}`,
      "new password": "owner",
      "old password's key": "owner + device credential",
    });
  });

  test("changing one signs out an app that keeps the password, which gets back in with the new one", async () => {
    const host = await hosts.start("off", "config.json");
    const key = createDeviceKey();
    const holding = (password: string): Credentials => ({
      password,
      key,
      keepsHostPassword: true,
    });
    const app = await host.connect("relay", holding(PASSWORD));
    const operator = await host.operator();
    expect(await savedSignInsOf(operator, key)).toEqual([]);

    await operator.setDaemonPassword({ password: NEW_PASSWORD });

    expect({
      session: await app.status(),
      "its key alone": await host.admissionOutcome("relay", { key }),
      "the old password": await host.admissionOutcome("relay", holding(PASSWORD)),
      "the new password": await host.admissionOutcome("relay", holding(NEW_PASSWORD)),
    }).toEqual({
      session: PASSWORD_WRONG,
      "its key alone": PASSWORD_REFUSED,
      "the old password": `refused incorrect_password [password], ${PASSWORD_WRONG}`,
      "the new password": "owner",
    });
  });

  test.each([
    { stored: "off" as const, "no credential": "owner", "saved password": "owner" },
    {
      stored: "everywhere" as const,
      "no credential": AUTH_REQUIRED,
      "saved password": AUTH_REQUIRED,
    },
  ])("removing one leaves access control $stored, as it was", async (row) => {
    const host = await hosts.start(row.stored, "config.json");
    const mintedKey = createDeviceKey();
    const sessions = await connectAll(host, {
      "Stable, direct": ["direct", { password: PASSWORD }],
      "Nightly first sign-in": ["relay", { password: PASSWORD, key: mintedKey }],
    });

    await (await host.operator()).setDaemonPassword({ password: null });

    expect({
      ...(await statuses(sessions)),
      "no credential": await host.admissionOutcome("direct", {}),
      // The password this host no longer has counts as none.
      "saved password": await host.admissionOutcome("direct", { password: PASSWORD }),
      "minted key": await host.admissionOutcome("direct", { key: mintedKey }),
    }).toEqual({
      "Stable, direct": SIGN_IN_NEEDED,
      "Nightly first sign-in": OPEN,
      "no credential": row["no credential"],
      "saved password": row["saved password"],
      "minted key": "owner + device credential",
    });
  });

  test("a remote Stable client cannot remove it, because nothing else would let it back in", async () => {
    const host = await hosts.start("everywhere", "config.json");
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

  test("the device that sets one gets no saved sign-in, and gets back in with the password", async () => {
    const host = await hosts.start("off", "none");
    const operator = await host.operator();
    const key = createDeviceKey();
    const caller = await host.connect("relay", { key, keepsHostPassword: true });

    const response = await caller.request({
      type: "daemon.auth.password.set.request",
      password: PASSWORD,
    });

    expect(response.payload).toMatchObject({ enrolledCredentialId: null });
    expect(await savedSignInsOf(operator, key)).toEqual([]);
    expect({
      caller: await caller.status(),
      "its key alone": await host.admissionOutcome("relay", { key }),
      "with the password": await host.admissionOutcome("relay", {
        password: PASSWORD,
        key,
        keepsHostPassword: true,
      }),
    }).toEqual({ caller: OPEN, "its key alone": PASSWORD_REFUSED, "with the password": "owner" });
  });

  test("the device that sets one keeps only the connection that asked", async () => {
    const host = await hosts.start("off", "none");
    const key = createDeviceKey();
    const sessions = await connectAll(host, {
      caller: ["direct", { key }],
      "same device, relay": ["relay", { key }],
      "another device": ["direct", { key: createDeviceKey() }],
    });

    await sessions.caller.request({ type: "daemon.auth.password.set.request", password: PASSWORD });

    expect(await statuses(sessions)).toEqual({
      caller: OPEN,
      "same device, relay": PASSWORD_NEEDED,
      "another device": PASSWORD_NEEDED,
    });
  });

  test.each(["direct", "relay"] as const)(
    "setting the first password gives a device that keeps it password standing and survives access control turning on, %s",
    async (route) => {
      const host = await hosts.start("off", "none");
      const operator = await host.operator();
      const setterKey = createDeviceKey();
      const sessions = await connectAll(host, {
        setter: [route, { key: setterKey, keepsHostPassword: true }],
        "other unprotected": [route, { key: createDeviceKey(), keepsHostPassword: true }],
        "Owner device": ["relay", { key: host.seed.devices.owner }],
        "Teammate device": ["direct", { key: host.seed.devices.teammate }],
        "local socket": ["socket", {}],
      });

      const setResponse = await sessions.setter.request({
        type: "daemon.auth.password.set.request",
        password: PASSWORD,
      });

      expect(setResponse.payload).toMatchObject({
        passwordConfigured: true,
        disconnectedSessionCount: 1,
        enrolledCredentialId: null,
      });
      expect(
        await reportedStandingOf(operator, { sessionId: await sessionIdOf(sessions.setter) }),
      ).toEqual({
        authMethod: "password",
        credentialId: null,
      });
      expect(
        await reportedStandingOf(operator, {
          sessionId: await sessionIdOf(sessions["Owner device"]),
        }),
      ).toEqual({
        authMethod: "device_key",
        credentialId: signedIn(sessions["Owner device"]).credentialId,
      });
      expect(
        await reportedStandingOf(operator, {
          credentialId: signedIn(sessions["Teammate device"]).credentialId,
        }),
      ).toEqual({
        authMethod: "device_key",
        credentialId: signedIn(sessions["Teammate device"]).credentialId,
      });
      expect(
        await reportedStandingOf(operator, {
          sessionId: await sessionIdOf(sessions["local socket"]),
        }),
      ).toEqual({
        authMethod: "local_credential",
        credentialId: null,
      });

      if (route === "relay") {
        const relayOnly = await operator.setAccessPolicy({ relayRequiresAuth: true });
        expect(relayOnly.disconnectedSessionCount).toBe(0);
        expect(await sessions.setter.status()).toBe(OPEN);
      }

      const accessOn = await operator.setAccessPolicy({ mode: "protected" });

      expect(accessOn.disconnectedSessionCount).toBe(0);
      expect(await savedSignInsOf(operator, setterKey)).toEqual([]);
      expect(await statuses(sessions)).toEqual({
        setter: OPEN,
        "other unprotected": PASSWORD_NEEDED,
        "Owner device": OPEN,
        "Teammate device": OPEN,
        "local socket": OPEN,
      });
    },
  );

  test.each([
    {
      route: "direct" as const,
      change: "changed" as const,
      password: NEW_PASSWORD,
      expected: PASSWORD_WRONG,
    },
    {
      route: "relay" as const,
      change: "changed" as const,
      password: NEW_PASSWORD,
      expected: PASSWORD_WRONG,
    },
    {
      route: "direct" as const,
      change: "removed" as const,
      password: null,
      expected: SIGN_IN_NEEDED,
    },
    {
      route: "relay" as const,
      change: "removed" as const,
      password: null,
      expected: SIGN_IN_NEEDED,
    },
  ])(
    "the device that set the first password is cut like any password session when another Owner $change it, $route",
    async ({ route, password, expected }) => {
      const host = await hosts.start("off", "none");
      const operator = await host.operator();
      const sessions = await connectAll(host, {
        setter: [route, { key: createDeviceKey(), keepsHostPassword: true }],
        "Owner device": ["relay", { key: host.seed.devices.owner }],
        "local socket": ["socket", {}],
      });

      await sessions.setter.request({
        type: "daemon.auth.password.set.request",
        password: PASSWORD,
      });
      await operator.setAccessPolicy({ mode: "protected" });
      expect(await sessions.setter.status()).toBe(OPEN);

      const updated = await operator.setDaemonPassword({ password });

      expect(updated.disconnectedSessionCount).toBe(1);
      expect(await statuses(sessions)).toEqual({
        setter: expected,
        "Owner device": OPEN,
        "local socket": OPEN,
      });
    },
  );

  test.each(["direct", "relay"] as const)(
    "an older client that does not keep the host password stays unprotected after setting it and is cut when access control turns on, %s",
    async (route) => {
      const host = await hosts.start("off", "none");
      const operator = await host.operator();
      const older = await host.connect(route, { key: createDeviceKey() });

      const setResponse = await older.request({
        type: "daemon.auth.password.set.request",
        password: PASSWORD,
      });

      expect(setResponse.payload).toMatchObject({
        passwordConfigured: true,
        enrolledCredentialId: null,
      });
      expect(await reportedStandingOf(operator, { sessionId: await sessionIdOf(older) })).toEqual({
        authMethod: "unprotected",
        credentialId: null,
      });

      const accessOn = await operator.setAccessPolicy({ mode: "protected" });

      expect(accessOn.disconnectedSessionCount).toBe(1);
      expect(await older.status()).toBe(SIGN_IN_NEEDED);
    },
  );

  test.each([
    {
      label: "saved sign-in",
      connect: (host: SeededHost) =>
        host.connect("direct", { key: host.seed.devices.owner, keepsHostPassword: true }),
      expectedStanding: (connection: Connection) => ({
        authMethod: "device_key",
        credentialId: signedIn(connection).credentialId,
      }),
    },
    {
      label: "local route",
      connect: (host: SeededHost) => host.connect("socket", { keepsHostPassword: true }),
      expectedStanding: () => ({
        authMethod: "local_credential",
        credentialId: null,
      }),
    },
  ])(
    "setting the first password from a $label keeps its own standing",
    async ({ connect, expectedStanding }) => {
      const host = await hosts.start("off", "none");
      const operator = await host.operator();
      const caller = await connect(host);

      await caller.request({ type: "daemon.auth.password.set.request", password: PASSWORD });

      expect(await reportedStandingOf(operator, { sessionId: await sessionIdOf(caller) })).toEqual(
        expectedStanding(caller),
      );

      await operator.setAccessPolicy({ mode: "protected" });
      await operator.setDaemonPassword({ password: NEW_PASSWORD });

      expect(await caller.status()).toBe(OPEN);
    },
  );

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

  // Only a client that sends the password as the socket opens, and nowhere else, gets in with the
  // password alone while holding a device key. No saved sign-in comes from that, and the relay
  // carries no password on open.
  const passwordAlone = (key: DeviceKey): Credentials => ({ upgradePassword: PASSWORD, key });
  const NOTHING_NEW = { enrolledCredentialId: null };

  test("ends every other session that the password alone admitted", async () => {
    const host = await hosts.start("everywhere", "config.json");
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
    const host = await hosts.start("everywhere", "config.json");
    const stable = await host.connect("direct", { password: PASSWORD });

    expect(await remove(stable)).toEqual(REFUSED);
    expect(await host.admissionOutcome("direct", { password: PASSWORD })).toBe("owner");
  });

  test("is refused from the keyless client that set it", async () => {
    const host = await hosts.start("relay only", "none");
    const setter = await host.connect("direct");
    expect(await add(setter)).toMatchObject(ADDED);

    expect(await remove(setter)).toEqual(REFUSED);
    expect(await setter.status()).toBe(OPEN);
  });

  test("is refused when that client asks before its own set has finished", async () => {
    const host = await hosts.start("relay only", "none");
    const setter = await host.connect("direct");

    const [added, removed] = await Promise.all([add(setter), remove(setter)]);

    expect(added).toMatchObject(ADDED);
    expect(removed).toEqual(REFUSED);
    expect(await host.admissionOutcome("direct", { password: PASSWORD })).toBe("owner");
  });

  test("signs in the device that set it, once it removes it", async () => {
    const host = await hosts.start("relay only", "none");
    const key = createDeviceKey();
    const setter = await host.connect("direct", { key });
    expect(await add(setter)).toMatchObject({ ...ADDED, ...NOTHING_NEW });

    const removal = await remove(setter);

    const returned = await host.connect("relay", { key });
    expect(returned.outcome).toBe("owner + device credential");
    expect(removal).toMatchObject({
      ...REMOVED,
      enrolledCredentialId: signedIn(returned).credentialId,
    });
  });

  test("stores nothing, and refuses nobody, where no route asks for an invitation", async () => {
    const host = await hosts.start("off", "config.json");
    const stable = await host.connect("relay", { password: PASSWORD });

    expect(await remove(stable)).toMatchObject({ ...REMOVED, ...NOTHING_NEW });

    expect(await host.admissionOutcome("relay", {})).toBe("owner");
  });

  test.each(["direct", "relay"] as const)(
    "is allowed from a password sign-in that enrolled a device key, which gets nothing new, %s",
    async (route) => {
      const host = await hosts.start("everywhere", "config.json");
      const key = createDeviceKey();
      const nightly = await host.connect(route, { password: PASSWORD, key });

      expect(await remove(nightly)).toMatchObject({ ...REMOVED, ...NOTHING_NEW });

      expect(await nightly.status()).toBe(OPEN);
      expect(await host.admissionOutcome(route, { key })).toBe("owner + device credential");
    },
  );

  test.each(["direct", "relay"] as const)(
    "signs in the app that removes it and had kept the password, %s",
    async (route) => {
      const host = await hosts.start("everywhere", "config.json");
      const key = createDeviceKey();
      const app = await host.connect(route, { password: PASSWORD, key, keepsHostPassword: true });

      const removal = await remove(app);
      const returned = await host.connect(route, { key });

      expect(returned.outcome).toBe("owner + device credential");
      expect(removal).toMatchObject({
        ...REMOVED,
        enrolledCredentialId: signedIn(returned).credentialId,
      });
    },
  );

  test("signs in the device that removes it, when it got in with the password alone", async () => {
    const host = await hosts.start("everywhere", "config.json");
    const key = createDeviceKey();
    const otherKey = createDeviceKey();
    const sessions = await connectAll(host, {
      caller: ["direct", passwordAlone(key)],
      other: ["direct", passwordAlone(otherKey)],
    });

    const removal = await remove(sessions.caller);
    expect(removal).toMatchObject({ ...REMOVED, disconnectedSessionCount: 1 });
    const returned = await host.connect("direct", { key });
    expect(removal).toMatchObject({ enrolledCredentialId: signedIn(returned).credentialId });

    expect({
      ...(await statuses(sessions)),
      "caller, direct": returned.outcome,
      "caller, relay": await host.admissionOutcome("relay", { key }),
      "other, direct": await host.admissionOutcome("direct", { key: otherKey }),
    }).toEqual({
      caller: OPEN,
      other: SIGN_IN_NEEDED,
      "caller, direct": "owner + device credential",
      "caller, relay": "owner + device credential",
      "other, direct": AUTH_REQUIRED,
    });
  });

  test("ties a session to the sign-in its device saved since it connected, and stores nothing new", async () => {
    const host = await hosts.start("everywhere", "config.json");
    const operator = await host.operator();
    const key = createDeviceKey();
    const caller = await host.connect("direct", passwordAlone(key));
    const saved = signedIn(await host.connect("direct", { password: PASSWORD, key }));

    expect(await remove(caller)).toMatchObject({ ...REMOVED, ...NOTHING_NEW });
    expect(await savedSignInsOf(operator, key)).toEqual([saved.credentialId]);

    await operator.revokeAccessCredential(saved.credentialId);

    expect(await caller.status()).toBe("closed 4401 Credential revoked");
  });

  test("refuses a device whose key has since joined another account, which a new password then disconnects", async () => {
    const host = await hosts.start("everywhere", "config.json");
    const key = createDeviceKey();
    const caller = await host.connect("direct", passwordAlone(key));
    const joined = await host.connect("direct", { key, invite: host.seed.invitations.direct });
    expect(joined.outcome).toBe("Invitee collaborator + device credential");

    const removal = await remove(caller);
    const passwordOnly = await host.admissionOutcome("direct", { password: PASSWORD });
    await (await host.operator()).setDaemonPassword({ password: NEW_PASSWORD });

    expect({ removal, passwordOnly, "caller, new password": await caller.status() }).toEqual({
      removal: REFUSED,
      passwordOnly: "owner",
      "caller, new password": PASSWORD_WRONG,
    });
  });

  test("keeps a password change from tying the Owner connection to the key's other account", async () => {
    const host = await hosts.start("everywhere", "config.json");
    const key = createDeviceKey();
    const sessions = {
      owner: await host.connect("direct", passwordAlone(key)),
      invitee: await host.connect("direct", { key, invite: host.seed.invitations.direct }),
    };
    await setPassword(sessions.owner, { password: NEW_PASSWORD, currentPassword: PASSWORD });
    const operator = await host.operator();

    for (const id of await savedSignInsOf(operator, key)) {
      await operator.revokeAccessCredential(id);
    }

    await expect
      .poll(() => statuses(sessions), { timeout: 10_000 })
      .toEqual({ owner: OPEN, invitee: "closed 4401 Credential revoked" });
  });

  test.each([
    {
      change: "turning access control on",
      mode: "off",
      source: "none",
      credentials: (key: DeviceKey) => ({ key }),
      make: (caller: Connection) =>
        caller.request({ type: "access.policy.set.request", mode: "protected" }),
    },
    {
      change: "removing the password",
      mode: "everywhere",
      source: "config.json",
      credentials: (key: DeviceKey) => ({ password: PASSWORD, key, keepsHostPassword: true }),
      make: remove,
    },
  ] as const)(
    "removing the sign-in $change gave a device ends the connection that asked",
    async ({ mode, source, credentials, make }) => {
      const host = await hosts.start(mode, source);
      const key = createDeviceKey();
      const sessions = await connectAll(host, {
        caller: ["direct", credentials(key)],
        "same device, relay": ["relay", credentials(key)],
      });
      await make(sessions.caller);
      // A change answers before the sessions it ends are gone.
      await expect
        .poll(() => statuses(sessions), { timeout: 10_000 })
        .toEqual({ caller: OPEN, "same device, relay": SIGN_IN_NEEDED });
      const operator = await host.operator();

      for (const id of await savedSignInsOf(operator, key)) {
        await operator.revokeAccessCredential(id);
      }

      await expect
        .poll(() => statuses(sessions), { timeout: 10_000 })
        .toEqual({
          caller: "closed 4401 Credential revoked",
          "same device, relay": SIGN_IN_NEEDED,
        });
    },
  );

  test("never signs in the local route", async () => {
    const host = await hosts.start("everywhere", "config.json");
    const key = createDeviceKey();
    const local = await host.connect("socket", { key });

    expect(await setPassword(local, { password: null })).toMatchObject({
      ...REMOVED,
      ...NOTHING_NEW,
    });

    expect(await host.admissionOutcome("direct", { key })).toBe(AUTH_REQUIRED);
  });

  test.each([
    ["a wrong current password", "config.json", "not-the-password", "incorrect_password"],
    ["a password set by the environment", "PASEO_PASSWORD", PASSWORD, "managed_by_env"],
  ] as const)("signs nobody in when it refuses %s", async (_, source, current, code) => {
    const host = await hosts.start("off", source);
    const key = createDeviceKey();
    const caller = await host.connect("direct", passwordAlone(key));

    expect(await setPassword(caller, { password: null, currentPassword: current })).toEqual({
      refused: code,
    });

    expect(await host.admissionOutcome("direct", { key })).toBe(PASSWORD_REFUSED);
  });

  /** A password host, and a device on it that got in with the password alone. */
  async function hostSavingPasswordWith(save: () => Promise<void>) {
    const { auth } = createCountingPassword(PASSWORD, { persistHash: save });
    const host = await hosts.startEmpty({ auth });
    const operator = await host.operator();
    await operator.setAccessPolicy({ relayRequiresAuth: true });
    const key = createDeviceKey();
    const caller = await host.connect("direct", passwordAlone(key));

    async function removeSavedSignIn(): Promise<void> {
      for (const id of await savedSignInsOf(operator, key)) {
        await operator.revokeAccessCredential(id);
      }
    }

    return { caller, removeSavedSignIn };
  }

  test("disconnects the device whose new sign-in is removed while the removal is being saved", async () => {
    let whileSaving = async () => {};
    const { caller, removeSavedSignIn } = await hostSavingPasswordWith(() => whileSaving());
    whileSaving = removeSavedSignIn;

    await Promise.allSettled([remove(caller)]);

    expect(await caller.status()).toBe("closed 4401 Credential revoked");
  });

  test("disconnects the device whose sign-in is removed after a removal that failed to save", async () => {
    let failures = 1;
    const { caller, removeSavedSignIn } = await hostSavingPasswordWith(async () => {
      if (failures-- > 0) throw new Error("disk full");
    });

    expect(await remove(caller)).toHaveProperty("refused");
    expect(await remove(caller)).toMatchObject({ ...REMOVED, ...NOTHING_NEW });
    await removeSavedSignIn();

    expect(await caller.status()).toBe("closed 4401 Credential revoked");
  });

  test("by config reload ends the same sessions", async () => {
    const host = await hosts.start("everywhere", "config.json");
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
    // T5b: "off" leaves the relay requirement behind, and nothing can clear it.
    expect(off).toBe("relay only");
    await expect(operator.setAccessPolicy({ relayRequiresAuth: false })).rejects.toThrow(
      "Invite-only relay cannot be turned off",
    );
    // T5: turning access off suspends invited devices.
    expect([afterOff["Owner device"], afterOff["Teammate device"]]).toEqual([OPEN, OPEN]);
  });

  test.each([
    ["turning on access control", { mode: "protected" as const }],
    ["requiring invites over relay", { relayRequiresAuth: true }],
  ])(
    "refuses %s when the caller's device key has already joined another account",
    async (_label, patch) => {
      const host = await hosts.start("off", "config.json");
      const key = createDeviceKey();
      const caller = await host.connect("direct", { upgradePassword: PASSWORD, key });
      const joined = await host.connect("direct", { key, invite: host.seed.invitations.direct });
      expect(joined.outcome).toBe("Invitee collaborator + device credential");

      const response = await caller.request({
        type: "access.policy.set.request",
        ...patch,
      });

      expect(response.type).toBe("rpc_error");
      expect(response.payload).toMatchObject({ code: "device_key_conflict" });
      expect(describePolicy((await (await host.operator()).getAccessStatus()).policy)).toBe("off");
      expect(await host.admissionOutcome("direct", { key })).toBe(
        "Invitee collaborator + device credential",
      );
    },
  );

  test("requiring relay invites signs in a device that got in with the password alone", async () => {
    const host = await hosts.start("off", "config.json");
    const key = createDeviceKey();
    const caller = await host.connect("direct", { upgradePassword: PASSWORD, key });

    const response = await caller.request({
      type: "access.policy.set.request",
      relayRequiresAuth: true,
    });

    const returned = await host.connect("relay", { key });
    expect(returned.outcome).toBe("owner + device credential");
    expect(response.payload).toMatchObject({
      enrolledCredentialId: signedIn(returned).credentialId,
    });
  });

  test.each(["config.json", "PASEO_PASSWORD"] as const)(
    "turning it off on a host with a password from %s signs nobody out, and the password stays",
    async (source) => {
      const host = await hosts.start("everywhere", source);
      const operator = await host.operator();
      const sessions = await connectAll(host, {
        "Stable, relay": ["relay", { password: PASSWORD }],
        "Owner device": ["direct", { key: host.seed.devices.owner }],
      });
      const signIns = (await operator.listAccessAccounts()).accounts;

      const { policy } = await operator.setAccessPolicy({ mode: "open" });

      expect(describePolicy(policy)).toBe("relay only");
      expect({
        ...(await statuses(sessions)),
        "no credential": await host.admissionOutcome("direct", {}),
        "the password": await host.admissionOutcome("direct", { password: PASSWORD }),
      }).toEqual({
        "Stable, relay": OPEN,
        "Owner device": OPEN,
        "no credential": PASSWORD_REFUSED,
        "the password": "owner",
      });
      expect((await operator.listAccessAccounts()).accounts).toHaveLength(signIns.length);
    },
  );

  test.each(["direct", "relay"] as const)(
    "a remote client with only the password can turn it on, %s",
    async (route) => {
      const host = await hosts.start("off", "PASEO_PASSWORD");
      const caller = await host.connect(route, { password: PASSWORD });

      const response = await caller.request({
        type: "access.policy.set.request",
        mode: "protected",
      });

      expect(response.payload).toMatchObject({ policy: { mode: "protected" } });
      expect(await caller.status()).toBe(OPEN);
    },
  );

  test("turning it on signs in the device that asks and keeps only that connection", async () => {
    const host = await hosts.start("off", "none");
    const key = createDeviceKey();
    const sessions = await connectAll(host, {
      caller: ["direct", { key }],
      "same device, relay": ["relay", { key }],
      "another device": ["direct", { key: createDeviceKey() }],
    });

    await sessions.caller.request({ type: "access.policy.set.request", mode: "protected" });
    // The change answers before the sessions it ends are gone.
    await expect
      .poll(() => sessions["another device"].status(), { timeout: 10_000 })
      .toBe(SIGN_IN_NEEDED);

    expect({
      ...(await statuses(sessions)),
      "its key afterwards": await host.admissionOutcome("relay", { key }),
    }).toEqual({
      caller: OPEN,
      "same device, relay": SIGN_IN_NEEDED,
      "another device": SIGN_IN_NEEDED,
      "its key afterwards": "owner + device credential",
    });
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
    // Connecting again, each is a device with no saved sign-in.
    expect([revokedKey, revokedAccountKey]).toEqual([AUTH_REQUIRED, AUTH_REQUIRED]);
  });

  test("a removed saved sign-in gives the device nothing, not even once access control is on", async () => {
    const host = await hosts.start("off", "none");
    const operator = await host.operator();
    const device = createDeviceKey();
    const invited = await host.connect("direct", {
      key: device,
      invite: host.seed.invitations.direct,
    });
    await operator.revokeAccessAccount(signedIn(invited).accountId);

    const back = await host.connect("direct", { key: device });
    await operator.setAccessPolicy({ mode: "protected" });

    expect({
      cut: await invited.status(),
      back: back.outcome,
      afterTurningOn: await back.status(),
      next: await host.admissionOutcome("direct", { key: device }),
      savedSignIns: await savedSignInsOf(operator, device),
    }).toEqual({
      cut: "closed 4401 Account revoked",
      back: "owner",
      afterTurningOn: SIGN_IN_NEEDED,
      next: AUTH_REQUIRED,
      // Connecting stored nothing for the key.
      savedSignIns: [],
    });
  });
});
