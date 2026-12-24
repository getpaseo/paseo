import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  createDeviceKey,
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
  type RunningHost,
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
const PASSWORD_REFUSED = `refused password_required [password], ${PASSWORD_NEEDED}`;
const NEW_PASSWORD = "rotated-password";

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

  test("removing one on a host that had it at boot leaves access off", async () => {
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
      "Stable, direct": OPEN,
      "Nightly first sign-in": OPEN,
      "no credential": "owner",
      "saved password": "owner",
      "minted key": "owner + device credential",
    });
  });

  test("a remote Stable client that removes it can sign back in", async () => {
    const host = await hosts.start("off", "config.json");
    const stable = await host.connect("relay", { password: PASSWORD });

    const response = await stable.request({
      type: "daemon.auth.password.set.request",
      password: null,
      currentPassword: PASSWORD,
    });

    expect(response.payload).toMatchObject({ passwordConfigured: false });
    expect({
      "its session": await stable.status(),
      "next connection": await host.admissionOutcome("relay", {}),
    }).toEqual({
      "its session": OPEN,
      "next connection": "owner",
    });
  });

  test("a remote client that sets one does not have its device key stored", async () => {
    const host = await hosts.start("off", "none");
    const key = createDeviceKey();
    const caller = await host.connect("direct", { key });
    expect(caller.outcome).toBe("owner");

    await caller.request({ type: "daemon.auth.password.set.request", password: PASSWORD });

    expect({
      caller: await caller.status(),
      "its key alone": await host.admissionOutcome("direct", { key }),
    }).toEqual({
      caller: OPEN,
      "its key alone": PASSWORD_REFUSED,
    });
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

  test.each(["config.json", "PASEO_PASSWORD"] as const)(
    "it can be turned off with a password from %s, which still gates every route",
    async (password) => {
      const host = await hosts.start("everywhere", password);
      const operator = await host.operator();

      const { policy } = await operator.setAccessPolicy({ mode: "open" });

      expect(operator.getLastServerInfoMessage()?.features?.accessControlOffWithPassword).toBe(
        true,
      );
      expect({
        // T5b: the relay requirement stays behind.
        reported: describePolicy(policy),
        "no credential, direct": await host.admissionOutcome("direct", {}),
        "no credential, relay": await host.admissionOutcome("relay", {}),
        "no credential, HTTP": await host.httpStatus("direct"),
        "unknown key": await host.admissionOutcome("direct", { key: createDeviceKey() }),
        password: await host.admissionOutcome("relay", { password: PASSWORD }),
        // T5: with access off, these keys are ignored.
        "Owner device": await host.admissionOutcome("direct", { key: host.seed.devices.owner }),
        "Teammate device": await host.admissionOutcome("relay", {
          key: host.seed.devices.teammate,
        }),
      }).toEqual({
        reported: "relay only",
        "no credential, direct": PASSWORD_REFUSED,
        "no credential, relay": PASSWORD_REFUSED,
        "no credential, HTTP": 401,
        "unknown key": PASSWORD_REFUSED,
        password: "owner",
        "Owner device": "owner + device credential",
        "Teammate device": "Teammate collaborator + device credential",
      });
    },
  );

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
    expect([revokedKey, revokedAccountKey]).toEqual([
      "refused credential_revoked [device_auth, invite], closed 4401 Device access revoked",
      "refused account_revoked [device_auth, invite], closed 4401 Account revoked",
    ]);
  });
});
