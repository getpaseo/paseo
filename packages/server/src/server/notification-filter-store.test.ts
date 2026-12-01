import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type pino from "pino";
import { afterEach, describe, expect, test } from "vitest";
import { DEFAULT_CLIENT_NOTIFICATION_FILTER } from "@getpaseo/protocol/notification-filters";

import { PRIVATE_FILE_MODE } from "./private-files.js";
import { ClientNotificationFilterStore } from "./notification-filter-store.js";

const MODE_MASK = 0o777;
const PERMISSIVE_FILE_MODE = 0o644;

function createLogger(): pino.Logger {
  const logger = {
    child: () => logger,
    debug: () => undefined,
    info: () => undefined,
    warn: () => undefined,
    error: () => undefined,
  };
  return logger as unknown as pino.Logger;
}

describe("ClientNotificationFilterStore", () => {
  const homes: string[] = [];

  afterEach(() => {
    for (const home of homes.splice(0)) {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("persists per-client filters atomically, repairs permissions, and resets default entries", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-notif-filter-"));
    homes.push(home);
    const filePath = path.join(home, "notification-filters.json");

    const store = new ClientNotificationFilterStore(createLogger(), filePath);
    expect(await store.getAsync("client-a")).toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);
    expect(store.hasAnyActiveFilter()).toBe(false);

    const updated = await store.set("client-a", {
      mode: "selected",
      matchers: [{ key: "plugin.owner", path: ["id"], values: ["alice"] }],
      includeMissing: false,
    });
    expect(updated).toEqual({
      mode: "selected",
      matchers: [{ key: "plugin.owner", path: ["id"], values: ["alice"] }],
      includeMissing: false,
    });
    expect(store.hasAnyActiveFilter()).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & MODE_MASK).toBe(PRIVATE_FILE_MODE);
      chmodSync(filePath, PERMISSIVE_FILE_MODE);
    }

    const reloaded = new ClientNotificationFilterStore(createLogger(), filePath);
    await reloaded.ensureLoaded();
    expect(reloaded.get("client-a")).toEqual(updated);
    expect(reloaded.hasAnyActiveFilter()).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(filePath).mode & MODE_MASK).toBe(PRIVATE_FILE_MODE);
    }

    await reloaded.set("client-a", { mode: "all", matchers: [], includeMissing: false });
    expect(reloaded.hasAnyActiveFilter()).toBe(false);
    expect(reloaded.get("client-a")).toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);
  });

  test("does not count mode=all entries with saved matchers as active filters", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-notif-filter-all-"));
    homes.push(home);
    const filePath = path.join(home, "notification-filters.json");

    const store = new ClientNotificationFilterStore(createLogger(), filePath);
    await store.set("client-a", {
      mode: "all",
      matchers: [{ key: "plugin.owner", path: ["id"], values: ["alice"] }],
      includeMissing: false,
    });
    expect(store.hasAnyActiveFilter()).toBe(false);
  });

  test("keeps in-memory state unchanged when persistence fails and handles corrupt files", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-notif-filter-err-"));
    homes.push(home);
    const filePath = path.join(home, "notification-filters.json");
    writeFileSync(filePath, "{broken-json", "utf8");

    const store = new ClientNotificationFilterStore(createLogger(), filePath, async () => {
      throw new Error("disk full");
    });
    await store.ensureLoaded();
    expect(store.get("client-a")).toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);

    await expect(
      store.set("client-a", {
        mode: "selected",
        matchers: [{ key: "plugin.owner", values: ["alice"] }],
      }),
    ).rejects.toThrow("disk full");
    expect(store.hasAnyActiveFilter()).toBe(false);
  });

  test("serializes concurrent set mutations and rejects blank clientId", async () => {
    const home = mkdtempSync(path.join(tmpdir(), "paseo-notif-filter-serial-"));
    homes.push(home);
    const filePath = path.join(home, "notification-filters.json");

    let activeWrites = 0;
    let maxConcurrentWrites = 0;
    const store = new ClientNotificationFilterStore(
      createLogger(),
      filePath,
      async (targetPath, content) => {
        activeWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
        await new Promise((resolve) => setTimeout(resolve, 10));
        activeWrites -= 1;
        writeFileSync(targetPath, content, "utf8");
      },
    );

    await expect(store.set("   ", { mode: "selected", matchers: [] })).rejects.toThrow(
      "Client ID is required",
    );

    await Promise.all([
      store.set("client-a", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["alice"] }],
        includeMissing: false,
      }),
      store.set("client-b", {
        mode: "selected",
        matchers: [{ key: "owner", values: ["bob"] }],
        includeMissing: false,
      }),
    ]);

    expect(maxConcurrentWrites).toBe(1);
    const reloaded = new ClientNotificationFilterStore(createLogger(), filePath);
    await reloaded.ensureLoaded();
    expect(reloaded.get("client-a").matchers[0]?.values).toEqual(["alice"]);
    expect(reloaded.get("client-b").matchers[0]?.values).toEqual(["bob"]);
  });
});
