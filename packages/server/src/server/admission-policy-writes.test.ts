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
 * When a password writes the stored access setting. `[T2]` removes every one of these writes.
 *
 * A configured password overrides the reported setting, so each test reads the stored one back by
 * restarting the host without its password.
 */

const hosts = createAdmissionHosts();

afterEach(() => hosts.stopAll());
afterAll(() => hosts.dispose());

/** The stored setting, read by restarting the host without a password. */
async function storedAccess(host: RunningHost): Promise<StoredAccess> {
  const restarted = await hosts.restart(host, "none");
  const { policy } = await (await restarted.operator()).getAccessStatus();
  return describePolicy(policy);
}

/** Run a host over a copy of the seeded home, then report what it left stored. */
async function storedAfter(
  stored: StoredAccess,
  password: PasswordSource,
  during?: (host: RunningHost) => Promise<void>,
): Promise<StoredAccess> {
  const host = await hosts.start(stored, password);
  await during?.(host);
  return storedAccess(host);
}

async function storedAfterForEach(
  password: PasswordSource,
): Promise<Record<StoredAccess, StoredAccess>> {
  return {
    off: await storedAfter("off", password),
    "relay only": await storedAfter("relay only", password),
    everywhere: await storedAfter("everywhere", password),
  };
}

const UNCHANGED = { off: "off", "relay only": "relay only", everywhere: "everywhere" };

describe("stored access after a password touches the host", () => {
  test("booting with a config.json password turns access on everywhere [T2]", async () => {
    expect(await storedAfterForEach("config.json")).toEqual({
      off: "everywhere",
      "relay only": "everywhere",
      everywhere: "everywhere",
    });
  });

  test("booting with PASEO_PASSWORD writes nothing", async () => {
    // T2: the one-time adoption stores "on" for a host like this with invited devices.
    expect(await storedAfterForEach("PASEO_PASSWORD")).toEqual(UNCHANGED);
  });

  test("booting without a password writes nothing", async () => {
    expect(await storedAfterForEach("none")).toEqual(UNCHANGED);
  });

  test("setting a password on a running host turns access on everywhere [T2]", async () => {
    const stored = await storedAfter("off", "none", async (host) => {
      await (await host.operator()).setDaemonPassword({ password: PASSWORD });
    });

    expect(stored).toBe("everywhere");
  });

  test("a config reload that brings a password turns access on everywhere [T2]", async () => {
    const stored = await storedAfter("off", "none", (host) =>
      host.reloadConfigPassword(PASSWORD_HASH),
    );

    expect(stored).toBe("everywhere");
  });

  test("the write latches the relay requirement, which outlives the password [T2] [T5b]", async () => {
    const booted = await hosts.start("off", "config.json");
    const host = await hosts.restart(booted, "none");
    const operator = await host.operator();

    const { policy } = await operator.setAccessPolicy({ mode: "open" });

    expect(describePolicy(policy)).toBe("relay only");
  });
});
