import path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { loadPersistedConfig, savePersistedConfig } from "./persisted-config.js";
import {
  copyHome,
  describePolicy,
  PASSWORD,
  PASSWORD_HASH,
  passwordAuth,
  readStoredAccess,
  removeHome,
  seedHome,
  startHost,
  type PasswordSource,
  type RunningHost,
  type SeededHome,
  type StoredAccess,
} from "./test-utils/admission-host.js";

/**
 * When a password writes the stored access setting. `[T2]` removes every one of these writes.
 *
 * A configured password overrides the reported setting, so each test reads the stored one back by
 * restarting the host without its password.
 */

const STORED: readonly StoredAccess[] = ["off", "relay only", "everywhere"];
const seeds = new Map<StoredAccess, SeededHome>();

beforeAll(async () => {
  for (const stored of STORED) {
    seeds.set(stored, await seedHome(stored));
  }
});

afterAll(async () => {
  for (const seed of seeds.values()) {
    await removeHome(seed.homeRoot);
  }
});

/** Run a host over a copy of the seeded home, then report what it left stored. */
async function storedAfter(
  stored: StoredAccess,
  password: PasswordSource,
  during?: (host: RunningHost, paseoHome: string) => Promise<void>,
): Promise<StoredAccess> {
  const homeRoot = await copyHome(seeds.get(stored)!);
  try {
    const host = await startHost(homeRoot, passwordAuth(password));
    try {
      await during?.(host, path.join(homeRoot, ".paseo"));
    } finally {
      await host.stop();
    }
    return await readStoredAccess(homeRoot);
  } finally {
    await removeHome(homeRoot);
  }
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
    const stored = await storedAfter("off", "none", async (host, paseoHome) => {
      const config = loadPersistedConfig(paseoHome);
      savePersistedConfig(paseoHome, {
        ...config,
        daemon: { ...config.daemon, auth: { password: PASSWORD_HASH } },
      });
      await (await host.operator()).reloadDaemonConfig();
    });

    expect(stored).toBe("everywhere");
  });

  test("the write latches the relay requirement, which outlives the password [T2] [T5b]", async () => {
    const homeRoot = await copyHome(seeds.get("off")!);
    try {
      const booted = await startHost(homeRoot, passwordAuth("config.json"));
      await booted.stop();

      const host = await startHost(homeRoot, undefined);
      try {
        const operator = await host.operator();
        const { policy } = await operator.setAccessPolicy({ mode: "open" });

        expect(describePolicy(policy)).toBe("relay only");
      } finally {
        await host.stop();
      }
    } finally {
      await removeHome(homeRoot);
    }
  });
});
