import { afterEach, describe, expect, test } from "vitest";
import { createTestLogger } from "../../../test-utils/test-logger.js";
import { createProviderAutoUpdater, type ProviderAutoUpdater } from "./provider-auto-update.js";

const updaters: ProviderAutoUpdater[] = [];
afterEach(() => {
  for (const updater of updaters.splice(0)) updater.stop();
});

function harness(input: { supported?: boolean; status?: "available" | "current" } = {}) {
  const updates: string[] = [];
  const state = { enabled: ["pi"], version: "2.0.0" };
  const updater = createProviderAutoUpdater({
    logger: createTestLogger(),
    listProviders: () => state.enabled,
    installations: {
      supportsAutoUpdate: () => input.supported ?? true,
      checkForUpdates: async () =>
        input.status === "current"
          ? { status: "current" as const }
          : { status: "available" as const, versions: [state.version] },
      update: (provider) => {
        updates.push(`${provider}@${state.version}`);
        return undefined as never;
      },
    },
  });
  updaters.push(updater);
  return { updater, updates, state };
}

describe("provider auto-update", () => {
  test("updates a provider once per release", async () => {
    const { updater, updates, state } = harness();
    await updater.run();
    await updater.run();
    state.version = "2.1.0";
    await updater.run();
    expect(updates).toEqual(["pi@2.0.0", "pi@2.1.0"]);
  });

  test("tries a release again after the setting is turned off and on", async () => {
    const { updater, updates, state } = harness();
    await updater.run();
    state.enabled = [];
    await updater.run();
    state.enabled = ["pi"];
    await updater.run();
    expect(updates).toEqual(["pi@2.0.0", "pi@2.0.0"]);
  });

  test("leaves a current or unsupported provider alone", async () => {
    const current = harness({ status: "current" });
    const unsupported = harness({ supported: false });
    await current.updater.run();
    await unsupported.updater.run();
    expect([...current.updates, ...unsupported.updates]).toEqual([]);
  });
});
