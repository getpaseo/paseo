import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { generateDeviceKeypair } from "@getpaseo/client/node";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { openDaemonDatabase } from "../database/index.js";
import { ConnectedHosts, connectedHostsSchema } from "./index.js";

const OWNER = { sourceId: "owner", manageSources: true };
const SAVED_AT = "2026-12-01T00:00:00.000Z";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A daemon home whose hosts can be opened again and again, as a restart does. */
async function createHome(hostsJson?: unknown) {
  const home = await createTempDir("paseo-saved-hosts-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(home));
  if (hostsJson !== undefined) {
    const text = typeof hostsJson === "string" ? hostsJson : JSON.stringify(hostsJson);
    await writeFile(join(home, "hosts.json"), text);
  }

  async function withHosts<T>(run: (hosts: ConnectedHosts) => Promise<T>): Promise<T> {
    const database = openDaemonDatabase({
      path: join(home, "paseo.db"),
      modules: [connectedHostsSchema],
      logger: pino({ level: "silent" }),
    });
    const hosts = new ConnectedHosts({
      home,
      database,
      pairings: { signingKey: generateDeviceKeypair(), byServerId: () => null },
      self: { serverId: "srv_self", label: "Self" },
    });
    try {
      return await run(hosts);
    } finally {
      await hosts.close().catch(() => {});
      database.close();
    }
  }

  return {
    withHosts,
    list: () => withHosts(async (hosts) => (await hosts.list()).hosts),
    readHostsJson: () => readFile(join(home, "hosts.json"), "utf8"),
    writeHostsJson: (value: unknown) => writeFile(join(home, "hosts.json"), JSON.stringify(value)),
  };
}

/** A `hosts.json` row as v0.23 wrote it. Disabled, so that nothing dials. */
function savedRow(registrationId: string, changes: Record<string, unknown> = {}) {
  return {
    registrationId,
    serverId: null,
    connection: "127.0.0.1:1",
    label: null,
    source: { id: "owner", key: `key-${registrationId}` },
    metadata: {},
    enabled: false,
    status: "disabled",
    targetDescription: "tcp://127.0.0.1:1",
    lastOnlineAt: null,
    nextRetryAt: null,
    error: null,
    ...changes,
  };
}

const V023_ROWS = [
  savedRow("hst_ssh", {
    serverId: "srv_ssh",
    connection: "ssh://deploy@build.example?password=hunter2",
    label: "Build box",
    targetDescription: "ssh://deploy@build.example",
    lastOnlineAt: SAVED_AT,
  }),
  savedRow("hst_socket", {
    connection: "unix:///run/paseo/paseo.sock",
    targetDescription: "unix:///run/paseo/paseo.sock",
  }),
  savedRow("hst_plugin", {
    source: { id: "plugin:fleet", key: "worker-1" },
    metadata: { team: "infra", 'quoted "key"': "línea" },
  }),
  savedRow("hst_moved", {
    serverId: "srv_moved",
    error: { code: "server_id_mismatch", message: "Daemon identity changed." },
  }),
];

test("takes over every host in hosts.json, in order, and leaves the file as it was", async () => {
  const home = await createHome(V023_ROWS);
  const before = await home.readHostsJson();

  const expected = V023_ROWS.map(({ connection: _secret, ...summary }) => summary);
  expect(await home.list()).toEqual(expected);
  expect(await home.list()).toEqual(expected);
  expect(await home.readHostsJson()).toBe(before);
});

test("keeps each connection, password included", async () => {
  const home = await createHome(V023_ROWS);
  await home.withHosts(async (hosts) => {
    for (const { connection, label, source, metadata, registrationId } of V023_ROWS) {
      // Adding the same source again is answered with the saved host only if nothing differs.
      const saved = await hosts.add(
        { connection, label: label ?? undefined, metadata, sourceKey: source.key },
        { sourceId: source.id, manageSources: false },
      );
      expect(saved.registrationId).toBe(registrationId);
    }
  });
});

test("reads hosts.json once, so removed hosts stay removed", async () => {
  const home = await createHome(V023_ROWS);
  await home.withHosts(async (hosts) => {
    for (const { registrationId } of V023_ROWS) await hosts.remove(registrationId, OWNER);
  });
  expect(await home.list()).toEqual([]);
});

test("does not take over a hosts.json that appears after the first start", async () => {
  const home = await createHome();
  expect(await home.list()).toEqual([]);
  await home.writeHostsJson(V023_ROWS);
  expect(await home.list()).toEqual([]);
});

test("takes over nothing from a hosts.json it cannot read, until someone repairs it", async () => {
  const home = await createHome([V023_ROWS[0], { registrationId: "hst_broken" }]);
  await expect(home.list()).rejects.toThrow("Cannot read saved connected hosts");

  await home.writeHostsJson(V023_ROWS);
  expect((await home.list()).map((host) => host.registrationId)).toEqual(
    V023_ROWS.map((row) => row.registrationId),
  );
});

test("keeps added and changed hosts across restarts", async () => {
  const home = await createHome();
  const [first, second] = await home.withHosts(async (hosts) => {
    const added = [
      await hosts.add({ connection: "127.0.0.1:1", metadata: { team: "infra" } }, OWNER),
      await hosts.add({ connection: "127.0.0.1:1", label: "Second" }, OWNER),
    ];
    for (const { registrationId } of added) {
      await hosts.update(registrationId, { enabled: false }, OWNER);
    }
    await hosts.update(added[0]!.registrationId, { label: "First", metadata: {} }, OWNER);
    return added;
  });

  expect(await home.list()).toMatchObject([
    { registrationId: first!.registrationId, label: "First", metadata: {}, enabled: false },
    { registrationId: second!.registrationId, label: "Second", enabled: false },
  ]);
});
