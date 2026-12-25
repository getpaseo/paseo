import { createHash } from "node:crypto";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { expect, test } from "vitest";
import { createPluginClientBundleStore, type PluginBundleFiles } from "./store";

const sha256 = async (contents: string) => createHash("sha256").update(contents).digest("hex");

class BundleFiles implements PluginBundleFiles {
  readonly contents = new Map<string, string>();
  readonly writes: string[] = [];
  async list() {
    return [...this.contents.keys()];
  }
  async read(name: string) {
    const contents = this.contents.get(name);
    if (contents === undefined) throw new Error("File disappeared");
    return contents;
  }
  async writeAtomic(name: string, contents: string) {
    this.writes.push(name);
    this.contents.set(name, contents);
  }
  async remove(name: string) {
    this.contents.delete(name);
  }
}

async function bundle(id: string, clientBundle: string) {
  return { id, clientBundle, clientBundleHash: await sha256(clientBundle) };
}

test("a cold store loads verified bundles and prunes versions missing from the latest catalog", async () => {
  const files = new BundleFiles();
  const old = await bundle("changed", "old");
  const kept = await bundle("kept", "Unicode: 折叠屏 🐚");
  await createPluginClientBundleStore(files, sha256).replace([old, kept]);
  const cold = createPluginClientBundleStore(files, sha256);
  expect(await cold.load()).toEqual([old, kept]);
  const changed = await bundle("changed", "new");
  await cold.replace([kept, changed]);
  expect(files.contents.size).toBe(2);
  expect(await createPluginClientBundleStore(files, sha256).load()).toEqual([kept, changed]);
  expect(files.writes).toHaveLength(3);
  await cold.replace([]);
  expect(files.contents.size).toBe(0);
});

test("same-length corruption, truncated files and unreadable files are not advertised", async () => {
  const files = new BundleFiles();
  const entries = await Promise.all([
    bundle("same-length", "good"),
    bundle("truncated", "long"),
    bundle("missing", "lost"),
  ]);
  await createPluginClientBundleStore(files, sha256).replace(entries);
  const names = [...files.contents.keys()];
  files.contents.set(names[0]!, "evil");
  files.contents.set(names[1]!, "lo");
  // The directory entry still exists while reading the file fails.
  const unreadable: PluginBundleFiles = {
    list: () => files.list(),
    read: (name) =>
      name === names[2] ? Promise.reject(new Error("Unreadable")) : files.read(name),
    writeAtomic: (name, contents) => files.writeAtomic(name, contents),
    remove: (name) => files.remove(name),
  };
  const cold = createPluginClientBundleStore(unreadable, sha256);
  expect(await cold.load()).toEqual([]);
  await cold.replace(entries);
  expect(await createPluginClientBundleStore(files, sha256).load()).toEqual(entries);
});

test("an interrupted atomic write leaves the prior catalog available for a cold reader", async () => {
  const files = new BundleFiles();
  const previous = await bundle("plugin", "previous");
  await createPluginClientBundleStore(files, sha256).replace([previous]);
  const failing: PluginBundleFiles = {
    list: () => files.list(),
    read: (name) => files.read(name),
    remove: (name) => files.remove(name),
    writeAtomic: async () => {
      throw new Error("Disk full");
    },
  };
  await expect(
    createPluginClientBundleStore(failing, sha256).replace([await bundle("plugin", "next")]),
  ).rejects.toThrow("Disk full");
  expect(await createPluginClientBundleStore(files, sha256).load()).toEqual([previous]);
});

interface CatalogRequest {
  requestId: string;
  cachedClientBundles?: Array<{ id: string; clientBundleHash: string }>;
}

/**
 * A real client over the app store, connected through its transport port to a host that answers
 * each catalog request with `respond`.
 */
async function connectClient({
  files,
  respond,
  digest = sha256,
}: {
  files: PluginBundleFiles;
  respond: (request: CatalogRequest) => object[];
  digest?: typeof sha256;
}) {
  let open = () => {};
  let receive: (data: unknown, binary: boolean) => void = () => {};
  const requests: CatalogRequest[] = [];
  const reply = (message: object) => receive(JSON.stringify({ type: "session", message }), false);
  const client = new DaemonClient({
    url: "ws://test",
    clientId: "plugin-cache-test",
    reconnect: { enabled: false },
    createPluginClientBundleStore: () => createPluginClientBundleStore(files, digest),
    transportFactory: () => ({
      send(data) {
        if (typeof data !== "string") return;
        const frame = JSON.parse(data);
        if (frame.type !== "session") return;
        const request = frame.message;
        if (request.type !== "plugin.catalog.get.request") return;
        requests.push(request);
        reply({
          type: "plugin.catalog.get.response",
          payload: { requestId: request.requestId, plugins: respond(request) },
        });
      },
      close() {},
      onOpen(handler) {
        open = handler;
        return () => {};
      },
      onMessage(handler) {
        receive = handler;
        return () => {};
      },
      onClose() {
        return () => {};
      },
      onError() {
        return () => {};
      },
    }),
  });
  const connecting = client.connect();
  open();
  reply({
    type: "status",
    payload: {
      status: "server_info",
      serverId: "cache-host",
      hostname: null,
      version: null,
      features: { plugins: true },
    },
  });
  await connecting;
  return { client, requests };
}

/** What a host sends once the client has advertised a matching hash. */
function withoutContents({ id, clientBundleHash }: { id: string; clientBundleHash: string }) {
  return { id, clientBundleHash };
}

test.each(["valid", "corrupt", "missing"])(
  "cold catalog uses a %s persisted bundle correctly",
  async (state) => {
    const files = new BundleFiles();
    const entry = await bundle("plugin", "good code");
    await createPluginClientBundleStore(files, sha256).replace([entry]);
    if (state === "corrupt") files.contents.set([...files.contents.keys()][0]!, "evil code");
    if (state === "missing") files.contents.clear();
    const { client, requests } = await connectClient({
      files,
      respond: (request) => [request.cachedClientBundles ? withoutContents(entry) : entry],
    });
    try {
      expect(await client.getPluginCatalog()).toEqual([entry]);
      if (state === "valid")
        expect(requests[0]?.cachedClientBundles).toEqual([withoutContents(entry)]);
      else expect(requests[0]).not.toHaveProperty("cachedClientBundles");
      await expect.poll(() => createPluginClientBundleStore(files, sha256).load()).toEqual([entry]);
    } finally {
      await client.close();
    }
  },
);

test("a bundle that does not match the host's declared hash is identified by its contents", async () => {
  const files = new BundleFiles();
  const received = await bundle("plugin", "received code");
  const declared = await sha256("declared code");
  let leaveOut = false;
  const respond = () => [
    leaveOut
      ? { id: "plugin", clientBundleHash: declared }
      : { id: "plugin", clientBundle: "received code", clientBundleHash: declared },
  ];
  const { client, requests } = await connectClient({ files, respond });
  try {
    expect(await client.getPluginCatalog()).toEqual([received]);
    await expect.poll(() => files.list()).toEqual([`plugin.${received.clientBundleHash}.js`]);

    expect(await client.getPluginCatalog()).toEqual([received]);
    expect(requests[1]?.cachedClientBundles).toEqual([withoutContents(received)]);

    leaveOut = true;
    await expect(client.getPluginCatalog()).rejects.toThrow(
      "left out the client bundle for plugin",
    );
  } finally {
    await client.close();
  }
});

test("a bundle from a host that sends no hash carries one the app computed", async () => {
  const files = new BundleFiles();
  const entry = await bundle("plugin", "older host code");
  const { client, requests } = await connectClient({
    files,
    respond: () => [{ id: "plugin", clientBundle: "older host code" }],
  });
  try {
    expect(await client.getPluginCatalog()).toEqual([entry]);
    expect(await client.getPluginCatalog()).toEqual([entry]);
    // Such a host cannot leave a bundle out, so nothing is advertised or stored for it.
    expect(requests[1]).not.toHaveProperty("cachedClientBundles");
    expect(files.writes).toEqual([]);
  } finally {
    await client.close();
  }
});

test("a client does not hash unchanged contents again on later catalog fetches", async () => {
  const files = new BundleFiles();
  const hashed: string[] = [];
  const digest = async (contents: string) => {
    hashed.push(contents);
    return sha256(contents);
  };
  const first = await bundle("current-host", "first version");
  const second = await bundle("current-host", "second version");
  const older = await bundle("older-host", "resent every time");
  let current = first;
  // Like the daemon, leave out a bundle only when the request names its id and hash.
  const respond = (request: CatalogRequest) => {
    const held = request.cachedClientBundles?.some(
      (cached) => cached.id === current.id && cached.clientBundleHash === current.clientBundleHash,
    );
    return [
      held ? withoutContents(current) : current,
      { id: older.id, clientBundle: older.clientBundle },
    ];
  };

  const warm = await connectClient({ files, respond, digest });
  try {
    for (let fetch = 0; fetch < 3; fetch++) {
      expect(await warm.client.getPluginCatalog()).toEqual([first, older]);
    }
    expect(warm.requests.map((request) => request.cachedClientBundles)).toEqual([
      undefined,
      [withoutContents(first)],
      [withoutContents(first)],
    ]);
    expect(hashed.toSorted()).toEqual(["first version", "resent every time"]);

    current = second;
    expect(await warm.client.getPluginCatalog()).toEqual([second, older]);
    expect(hashed.toSorted()).toEqual(["first version", "resent every time", "second version"]);
    await expect.poll(() => files.list()).toEqual([`current-host.${second.clientBundleHash}.js`]);
  } finally {
    await warm.client.close();
  }

  // A cold client verifies the stored file, then serves the cache hit without hashing it again.
  hashed.length = 0;
  const cold = await connectClient({ files, respond, digest });
  try {
    expect(await cold.client.getPluginCatalog()).toEqual([second, older]);
    expect(await cold.client.getPluginCatalog()).toEqual([second, older]);
    expect(cold.requests[0]?.cachedClientBundles).toEqual([withoutContents(second)]);
    expect(hashed.toSorted()).toEqual(["resent every time", "second version"]);
  } finally {
    await cold.client.close();
  }
});
