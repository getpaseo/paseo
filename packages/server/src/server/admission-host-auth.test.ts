import { afterAll, afterEach, describe, expect, test } from "vitest";
import { createDeviceKey, ROUTES } from "./test-utils/admission-client.js";
import { createAdmissionHosts, type RunningHost } from "./test-utils/admission-host.js";
import { createPairingToken } from "./test-utils/host-pairings.js";

/** How a daemon answers another host that signs in with its key. */

const NOT_PAIRED =
  "refused credential_revoked [device_auth, invite], closed 4401 Device access revoked";

const hosts = createAdmissionHosts();
afterEach(() => hosts.stopAll());
afterAll(() => hosts.dispose());

/** Signs in over the relay, which also ties the host's proof to the encrypted channel. */
async function pairHost(host: RunningHost, serverId = "srv_dialer") {
  const key = createDeviceKey();
  const token = await createPairingToken(host, []);
  const connection = await host.connect("relay", { key, hostAuth: { serverId, token } });
  return { key, token, connection };
}

describe("a host signing in on an open host", () => {
  test.each(ROUTES)("is refused over %s with a key nobody paired", async (route) => {
    const host = await hosts.startEmpty({});
    const key = createDeviceKey();

    expect(await host.admissionOutcome(route, { key, hostAuth: { serverId: "srv_x" } })).toBe(
      NOT_PAIRED,
    );
    // The same key without `hostAuth` is an ordinary device, and an open host lets it in.
    expect(await host.admissionOutcome(route, { key })).toBe("owner");
  });

  test("gets in with a token once, and then with its key alone", async () => {
    const host = await hosts.startEmpty({});
    const { key, token, connection } = await pairHost(host);
    expect(connection.outcome).toBe("srv_dialer permissions() + device credential");

    const hostAuth = { serverId: "srv_dialer" };
    expect(await host.admissionOutcome("direct", { key, hostAuth })).toBe(connection.outcome);

    const other = { key: createDeviceKey(), hostAuth: { serverId: "srv_other", token } };
    expect(await host.admissionOutcome("direct", other)).toBe(
      "refused invite_used [invite], closed 4401 Invite already used",
    );
  });

  // The owner-only local socket lets its user in before any key is read, so it is not a case here.
  test.each(["direct", "relay"] as const)(
    "is not let in over %s as an ordinary device",
    async (route) => {
      const host = await hosts.startEmpty({});
      const { key } = await pairHost(host);

      expect(await host.admissionOutcome(route, { key })).toMatch(/^refused invalid_credential/);
      expect(
        await host.admissionOutcome("direct", { key, hostAuth: { serverId: "srv_dialer" } }),
      ).toBe("srv_dialer permissions() + device credential");
    },
  );

  test("is refused when it repeats the proof of an earlier connection", async () => {
    const host = await hosts.startEmpty({});
    const { key } = await pairHost(host);
    const hostAuth = { serverId: "srv_dialer" };
    const proofs: Record<string, unknown>[] = [];
    const original = { key, hostAuth, onProof: (p: Record<string, unknown>) => proofs.push(p) };
    expect(await host.admissionOutcome("direct", original)).toBe(
      "srv_dialer permissions() + device credential",
    );
    expect(proofs).toHaveLength(1);

    expect(
      await host.admissionOutcome("direct", { key, hostAuth, recordedProof: proofs[0] }),
    ).toMatch(/^refused invalid_credential/);
  });

  test("is cut off and stays out once its account is revoked", async () => {
    const host = await hosts.startEmpty({});
    const { key, connection } = await pairHost(host);
    const operator = await host.operator();

    await operator.revokeAccessAccount(connection.accountId!);

    expect(await connection.status()).toMatch(/^closed 4401/);
    expect(
      await host.admissionOutcome("relay", { key, hostAuth: { serverId: "srv_dialer" } }),
    ).toBe(NOT_PAIRED);
  });

  test("without permissions is signed in and may do nothing", async () => {
    const host = await hosts.startEmpty({});
    const { connection } = await pairHost(host);

    for (const message of [
      { type: "fetch_workspaces_request" },
      { type: "hosts.list.request" },
      { type: "access.accounts.list.request" },
      { type: "daemon.get_status.request" },
      { type: "daemon.clients.list.request" },
    ]) {
      const response = await connection.request(message);
      expect([message.type, response.type, response.payload?.code]).toEqual([
        message.type,
        "rpc_error",
        message.type.startsWith("hosts.") ? "permission_denied" : "access_denied",
      ]);
    }
    expect(await connection.status()).toBe("open");
  });

  test("with a person's invite is told so, and the invite still works for a person", async () => {
    const host = await hosts.startEmpty({});
    const operator = await host.operator();
    const { token } = await operator.createAccessInvitation({
      targetKind: "new_account",
      targetLabel: "Alice",
      targetPermissions: ["workspace.read"],
    });

    expect(
      await host.admissionOutcome("direct", {
        key: createDeviceKey(),
        hostAuth: { serverId: "srv_dialer", token },
      }),
    ).toBe("refused wrong_invite_kind [], closed 4401 Wrong invite kind");
    expect(
      await host.admissionOutcome("direct", { key: createDeviceKey(), invite: token }),
    ).toMatch(/^Alice .* \+ device credential$/);
  });
});
