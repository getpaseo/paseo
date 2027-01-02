import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import pino from "pino";
import { afterEach, expect, test } from "vitest";
import { createTempDir, removeTempDir } from "../../test-utils/temp-dir.js";
import { openDaemonDatabase, type DaemonDatabase } from "../database/index.js";
import { connectedHostsSchema, SavedHosts, type SavedHost } from "./saved-hosts.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

/** A daemon home whose saved hosts can be opened again, as a daemon restart does. */
async function createHome() {
  const home = await createTempDir("paseo-saved-hosts-", { cleanup: "manual" });
  cleanups.push(() => removeTempDir(home));
  const hostsJson = join(home, "hosts.json");
  let database: DaemonDatabase | undefined;
  cleanups.push(() => database?.close());
  return {
    restart(): SavedHosts {
      database?.close();
      database = openDaemonDatabase({
        path: join(home, "paseo.db"),
        modules: [connectedHostsSchema],
        logger: pino({ level: "silent" }),
      });
      return new SavedHosts({ database, home });
    },
    /** What is on disk, which `load()` would filter through the schema. */
    storedRecords: () =>
      database!
        .read((sql) => sql.all<{ record_json: string }>("SELECT record_json FROM connected_hosts"))
        .map((row) => JSON.parse(row.record_json)),
    writeHostsJson: (value: unknown) =>
      writeFile(hostsJson, typeof value === "string" ? value : JSON.stringify(value)),
    readHostsJson: () => readFile(hostsJson, "utf8"),
  };
}

function savedHost(registrationId: string, changes: Partial<SavedHost> = {}): SavedHost {
  return {
    registrationId,
    serverId: null,
    connection: "127.0.0.1:1",
    label: null,
    source: { id: "owner", key: `key-${registrationId}` },
    metadata: {},
    enabled: true,
    targetDescription: "tcp://127.0.0.1:1",
    lastOnlineAt: null,
    ...changes,
  };
}

const SSH_HOST = savedHost("hst_ssh", {
  serverId: "srv_ssh",
  connection: "ssh://deploy@build.example?password=hunter2",
  label: "Build box",
  targetDescription: "ssh://deploy@build.example",
  lastOnlineAt: "2026-12-01T00:00:00.000Z",
});
const PLUGIN_HOST = savedHost("hst_plugin", {
  source: { id: "plugin:fleet", key: "worker-1" },
  // SQLite text columns cut a string at a NUL byte and mangle a lone surrogate.
  metadata: { team: "infra", 'quoted "key"': "nul\u0000 and \ud800" },
  label: "línea\u0000two",
  enabled: false,
});

/** The rows `hosts.json` held: each saved host beside the connection status at the last write. */
const HOSTS_JSON = [
  { ...SSH_HOST, status: "online", nextRetryAt: null, error: null },
  {
    ...PLUGIN_HOST,
    status: "error",
    nextRetryAt: "2026-12-01T00:00:30.000Z",
    error: { code: "server_id_mismatch", message: "Daemon identity changed." },
  },
];

test("keeps added, changed and removed hosts across restarts, oldest first", async () => {
  const home = await createHome();
  const saved = home.restart();
  expect(await saved.load()).toEqual([]);
  saved.save(SSH_HOST);
  saved.save(PLUGIN_HOST);
  const renamed = { ...SSH_HOST, label: "Renamed", enabled: false };
  saved.save(renamed);

  expect(await home.restart().load()).toEqual([renamed, PLUGIN_HOST]);

  home.restart().remove(SSH_HOST.registrationId);
  expect(await home.restart().load()).toEqual([PLUGIN_HOST]);
});

test("does not store connection status", async () => {
  const home = await createHome();
  const saved = home.restart();
  await saved.load();
  const live = { ...SSH_HOST, status: "online", nextRetryAt: null, error: null, version: "9.9.9" };
  saved.save(live);

  expect(home.storedRecords()).toStrictEqual([SSH_HOST]);
});

test("imports every host in hosts.json, in order, and leaves the file as it was", async () => {
  const home = await createHome();
  await home.writeHostsJson(HOSTS_JSON);
  const before = await home.readHostsJson();

  expect(await home.restart().load()).toEqual([SSH_HOST, PLUGIN_HOST]);
  expect(await home.restart().load()).toEqual([SSH_HOST, PLUGIN_HOST]);
  expect(await home.readHostsJson()).toBe(before);
});

test("imports hosts.json once, so removed hosts stay removed", async () => {
  const home = await createHome();
  await home.writeHostsJson(HOSTS_JSON);
  const saved = home.restart();
  for (const host of await saved.load()) saved.remove(host.registrationId);

  expect(await home.restart().load()).toEqual([]);
});

test("ignores a hosts.json written after the first start, as a downgraded daemon does", async () => {
  const home = await createHome();
  expect(await home.restart().load()).toEqual([]);
  await home.writeHostsJson(HOSTS_JSON);

  expect(await home.restart().load()).toEqual([]);
});

test.each([
  ["is not JSON", "{"],
  ["has a row it cannot read", [HOSTS_JSON[0], { registrationId: "hst_broken" }]],
])("imports nothing while hosts.json %s, and imports it once repaired", async (_name, content) => {
  const home = await createHome();
  await home.writeHostsJson(content);
  await expect(home.restart().load()).rejects.toThrow("Cannot read saved connected hosts");

  // The repair drops the readable first host, which must not have been imported already.
  await home.writeHostsJson([HOSTS_JSON[1]]);
  expect(await home.restart().load()).toEqual([PLUGIN_HOST]);
});
