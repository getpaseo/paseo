import { afterAll, afterEach, describe, expect, test } from "vitest";
import {
  createAdmissionHosts,
  describePolicy,
  PASSWORD,
  PASSWORD_HASH,
  type PasswordSource,
  type RunningHost,
  type StoredAccess,
} from "./test-utils/admission-host.js";

/**
 * A host password never writes the access setting, and the host reports the setting it stores.
 * Each test also reads the setting back by restarting the host without its password, which is what
 * an older host left behind and what removing the password leads to.
 */

const hosts = createAdmissionHosts();

afterEach(() => hosts.stopAll());
afterAll(() => hosts.dispose());

async function reportedAccess(host: RunningHost): Promise<StoredAccess> {
  const { policy } = await (await host.operator()).getAccessStatus();
  return describePolicy(policy);
}

/** Run a host over a copy of the seeded home, then report what it says and what it left stored. */
async function accessAfter(
  stored: StoredAccess,
  password: PasswordSource,
  during?: (host: RunningHost) => Promise<void>,
): Promise<{ reported: StoredAccess; stored: StoredAccess }> {
  const host = await hosts.start(stored, password);
  await during?.(host);
  const reported = await reportedAccess(host);
  return { reported, stored: await reportedAccess(await hosts.restart(host, "none")) };
}

async function accessAfterForEach(
  password: PasswordSource,
  during?: (host: RunningHost) => Promise<void>,
) {
  return {
    off: await accessAfter("off", password, during),
    "relay only": await accessAfter("relay only", password, during),
    everywhere: await accessAfter("everywhere", password, during),
  };
}

const UNCHANGED = {
  off: { reported: "off", stored: "off" },
  "relay only": { reported: "relay only", stored: "relay only" },
  everywhere: { reported: "everywhere", stored: "everywhere" },
};

describe("access control on a host with a password", () => {
  test.each(["config.json", "PASEO_PASSWORD", "none"] as const)(
    "starting with a password from %s writes nothing",
    async (password) => {
      expect(await accessAfterForEach(password)).toEqual(UNCHANGED);
    },
  );

  test("setting a password on a running host changes nothing", async () => {
    expect(
      await accessAfterForEach("none", async (host) => {
        await (await host.operator()).setDaemonPassword({ password: PASSWORD });
      }),
    ).toEqual(UNCHANGED);
  });

  test("a config reload that brings a password changes nothing", async () => {
    expect(
      await accessAfterForEach("none", (host) => host.reloadConfigPassword(PASSWORD_HASH)),
    ).toEqual(UNCHANGED);
  });

  test("tells apps that the password and access control are separate settings", async () => {
    const host = await hosts.start("off", "config.json");
    const serverInfo = (await host.operator()).getLastServerInfoMessage();

    expect(serverInfo?.features?.independentHostPassword).toBe(true);
  });

  test("still asks HTTP requests for the password when access control is off", async () => {
    const host = await hosts.start("off", "config.json");

    expect({
      none: await host.httpStatus("direct"),
      right: await host.httpStatus("direct", PASSWORD),
      wrong: await host.httpStatus("direct", "not-the-password"),
    }).toEqual({ none: 401, right: 200, wrong: 401 });
  });

  test("stores nothing for a device without a key that brings the password", async () => {
    const host = await hosts.start("off", "config.json");
    const operator = await host.operator();
    const before = await operator.listAccessAccounts();

    const outcomes = [
      await host.admissionOutcome("direct", { password: PASSWORD, keepsHostPassword: true }),
      await host.admissionOutcome("relay", { password: PASSWORD, keepsHostPassword: true }),
    ];

    expect(outcomes).toEqual(["owner", "owner"]);
    expect((await operator.listAccessAccounts()).accounts).toEqual(before.accounts);
  });
});
