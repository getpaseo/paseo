import { describe, expect, it } from "vitest";
import {
  defaultInstallHosts,
  describeHostFailures,
  directoryHost,
  directoryHosts,
  findPlugin,
  hostPlugins,
  hostsHaveSettled,
  installHostState,
  pluginCopy,
  pluginExceptions,
  pluginHostRow,
  pluginsAcrossHosts,
  pluginsOnOtherHosts,
  resolvePluginScope,
  type PluginHost,
} from "./plugin-hosts";
import { copyOf, listedPlugin, localPlugin, pluginHost, updateFor } from "./plugin-hosts.fixtures";

const names = (hosts: readonly { serverId: string }[]) => hosts.map((host) => host.serverId);
const copyNames = (copies: readonly { host: PluginHost }[]) =>
  copies.map((copy) => copy.host.serverId);

const laptop = pluginHost("laptop", [
  copyOf(listedPlugin("acme/notes")),
  copyOf(listedPlugin("acme/timer"), { update: updateFor("acme/timer") }),
]);
const desk = pluginHost("desk", [
  copyOf(listedPlugin("acme/notes", { enabled: false })),
  copyOf(listedPlugin("acme/timer"), { error: "Cannot find module" }),
]);
const box = pluginHost("box", [copyOf(localPlugin("scratch"))]);
const away = pluginHost("away", [], { state: "offline" });
const hosts = [laptop, desk, box, away];

function plugin(id: string, from: readonly PluginHost[] = hosts) {
  return pluginsAcrossHosts(from).find((entry) => entry.id === id)!;
}

describe("resolvePluginScope", () => {
  it("shows every host until one is chosen", () => {
    expect(resolvePluginScope(hosts, null)).toEqual({ kind: "all" });
  });

  it("shows the chosen host", () => {
    expect(resolvePluginScope(hosts, "desk")).toEqual({ kind: "host", host: desk });
  });

  it("falls back to every host once the chosen one is removed", () => {
    expect(resolvePluginScope(hosts, "sold")).toEqual({ kind: "all" });
  });

  it("keeps showing a chosen host while it is offline", () => {
    expect(resolvePluginScope(hosts, "away")).toEqual({ kind: "host", host: away });
  });

  it("shows the only configured host on its own, whatever was chosen", () => {
    expect(resolvePluginScope([laptop], "sold")).toEqual({ kind: "host", host: laptop });
  });
});

describe("hostsHaveSettled", () => {
  const loading = pluginHost("slow", [], { state: "loading" });
  const connecting = pluginHost("new", [], { state: "connecting" });

  it("waits for a connected host's plugins", () => {
    expect(hostsHaveSettled([laptop, loading])).toBe(false);
  });

  it("does not wait for a host that is still connecting once another has answered", () => {
    expect(hostsHaveSettled([laptop, connecting])).toBe(true);
    expect(hostsHaveSettled([away, connecting])).toBe(false);
  });

  it("settles when no host can answer", () => {
    expect(hostsHaveSettled([away])).toBe(true);
  });
});

describe("pluginsAcrossHosts", () => {
  it("lists each plugin once with every connected host that has it", () => {
    const plugins = pluginsAcrossHosts(hosts);
    expect(plugins.map((entry) => [entry.id, copyNames(entry.copies)])).toEqual([
      ["acme/notes", ["laptop", "desk"]],
      ["scratch", ["box"]],
      ["acme/timer", ["laptop", "desk"]],
    ]);
  });

  it("leaves out hosts that are not ready", () => {
    const stale = pluginHost("away", [copyOf(listedPlugin("acme/old"))], { state: "offline" });
    expect(pluginsAcrossHosts([laptop, stale]).map((entry) => entry.id)).toEqual([
      "acme/notes",
      "acme/timer",
    ]);
  });

  it("can install a listed plugin elsewhere, and a local folder nowhere", () => {
    expect(plugin("acme/notes").source).toBe("acme/notes");
    expect(plugin("scratch").source).toBeUndefined();
  });

  it("uses the listed copy's source when another host runs the plugin from a folder", () => {
    const dev = pluginHost("dev", [copyOf(localPlugin("acme/notes"))]);
    expect(plugin("acme/notes", [dev, laptop])).toMatchObject({
      listingId: "acme/notes",
      source: "acme/notes",
    });
  });
});

describe("pluginExceptions", () => {
  it("names the hosts where a plugin is disabled or failed", () => {
    expect(names(pluginExceptions(plugin("acme/notes")).disabled)).toEqual(["desk"]);
    expect(names(pluginExceptions(plugin("acme/timer")).failed)).toEqual(["desk"]);
    expect(pluginExceptions(plugin("acme/notes")).disabledEverywhere).toBe(false);
  });

  it("counts a plugin that failed while disabled as failed only", () => {
    const broken = pluginHost("broken", [
      copyOf(listedPlugin("acme/notes", { enabled: false }), { error: "Boom" }),
    ]);
    const exceptions = pluginExceptions(plugin("acme/notes", [broken]));
    expect(names(exceptions.failed)).toEqual(["broken"]);
    expect(exceptions.disabled).toEqual([]);
  });
});

describe("where a plugin can be installed", () => {
  const noRegistry = pluginHost("old", [], { installs: { listings: false, sources: true } });
  const outdated = pluginHost("ancient", [], { state: "unsupported" });
  const listing = { listingId: "acme/notes", source: "acme/notes" };

  it("tells installed, available, offline and outdated hosts apart", () => {
    const entry = plugin("acme/notes");
    const states = [laptop, box, away, outdated].map((host) =>
      installHostState(host, listing, entry),
    );
    expect(states).toEqual(["installed", "available", "offline", "unsupported"]);
  });

  it("does not offer a listing to a host that cannot read the directory", () => {
    expect(installHostState(noRegistry, listing, undefined)).toBe("unsupported");
    expect(installHostState(noRegistry, { source: "npm:notes" }, undefined)).toBe("available");
  });

  it("starts with every connected host that lacks the plugin", () => {
    const installable = listing;
    const entry = plugin("acme/notes");
    const all = { kind: "all" } as const;
    expect(defaultInstallHosts({ hosts, scope: all, installable, entry })).toEqual(["box"]);
    expect(defaultInstallHosts({ hosts, scope: all, installable, entry: undefined })).toEqual([
      "laptop",
      "desk",
      "box",
    ]);
  });

  it("starts with only the shown host", () => {
    const scope = { kind: "host", host: desk } as const;
    expect(defaultInstallHosts({ hosts, scope, installable: listing, entry: undefined })).toEqual([
      "desk",
    ]);
  });

  it("retries only the hosts that failed, unless another host is shown", () => {
    const input = { hosts, installable: listing, entry: undefined, failedOn: ["box"] };
    expect(defaultInstallHosts({ ...input, scope: { kind: "all" } })).toEqual(["box"]);
    expect(defaultInstallHosts({ ...input, scope: { kind: "host", host: desk } })).toEqual([
      "desk",
    ]);
  });

  it("retries hosts the filter hides, and none when the failed ones are offline", () => {
    const input = { hosts, installable: listing, entry: undefined };
    const scope = { kind: "host", host: desk } as const;
    expect(defaultInstallHosts({ ...input, scope, failedOn: ["desk", "box"] })).toEqual([
      "desk",
      "box",
    ]);
    expect(defaultInstallHosts({ ...input, scope: { kind: "all" }, failedOn: ["away"] })).toEqual(
      [],
    );
  });

  it("lists what the shown host is missing, without local folders", () => {
    const plugins = pluginsAcrossHosts(hosts);
    expect(pluginsOnOtherHosts(plugins, box).map((entry) => entry.id)).toEqual([
      "acme/notes",
      "acme/timer",
    ]);
    expect(pluginsOnOtherHosts(plugins, away)).toEqual([]);
  });
});

describe("pluginHostRow", () => {
  const rowOn = (host: PluginHost, id: string) =>
    pluginHostRow(host, plugin(id, [host, ...hosts.filter((other) => other !== host)]), undefined);

  it("says how an installed plugin is doing on the host", () => {
    expect(rowOn(laptop, "acme/notes")).toMatchObject({ kind: "installed", state: "enabled" });
    expect(rowOn(laptop, "acme/timer")).toMatchObject({ kind: "installed", state: "outdated" });
    expect(rowOn(desk, "acme/notes")).toMatchObject({ kind: "installed", state: "disabled" });
    expect(rowOn(desk, "acme/timer")).toMatchObject({ kind: "installed", state: "failed" });
  });

  it("puts what stops the plugin before its update", () => {
    const update = updateFor("acme/notes");
    const enabled = listedPlugin("acme/notes");
    const disabled = listedPlugin("acme/notes", { enabled: false });
    const off = pluginHost("off", [copyOf(disabled, { update })]);
    const blocked = pluginHost("blocked", [copyOf(enabled, { update, blocked: true })]);
    const broken = pluginHost("broken", [copyOf(disabled, { update, error: "Boom" })]);
    const states = [off, blocked, broken].map((host) => rowOn(host, "acme/notes"));
    expect(states).toMatchObject([
      { state: "disabled" },
      { state: "blocked" },
      { state: "failed" },
    ]);
  });

  it("names the running change instead, whether or not the plugin is there yet", () => {
    const entry = plugin("acme/notes");
    expect(pluginHostRow(laptop, entry, { kind: "update", status: "running" })).toEqual({
      kind: "changing",
      change: "update",
    });
    expect(pluginHostRow(box, entry, { kind: "install", status: "running" })).toEqual({
      kind: "changing",
      change: "install",
    });
  });

  it("offers Install where the host can, and Retry after it failed", () => {
    const failed = { kind: "install", status: "failed", error: "No space" } as const;
    expect(rowOn(box, "acme/notes")).toEqual({ kind: "installable", retry: false });
    expect(pluginHostRow(box, plugin("acme/notes"), failed)).toEqual({
      kind: "installable",
      retry: true,
    });
  });

  it("gives the reason where the host cannot install it", () => {
    const readOnly = pluginHost("read-only", [], { canManage: false });
    const ancient = pluginHost("ancient", [], { state: "unsupported" });
    const silent = pluginHost("silent", [], { state: "failed" });
    const reasons = [
      rowOn(laptop, "scratch"),
      rowOn(readOnly, "acme/notes"),
      rowOn(ancient, "acme/notes"),
      rowOn(silent, "acme/notes"),
    ];
    expect(reasons).toEqual([
      { kind: "notInstallable", reason: "local" },
      { kind: "notInstallable", reason: "permission" },
      { kind: "notInstallable", reason: "unsupported" },
      { kind: "notInstallable", reason: "failed" },
    ]);
    expect(rowOn(away, "scratch")).toEqual({ kind: "offline" });
  });

  it("shows a host as offline whatever it had when last seen", () => {
    const gone = pluginHost("gone", [copyOf(localPlugin("scratch"))], { state: "offline" });
    const subject = { kind: "installed", serverId: "gone", pluginId: "scratch" } as const;
    expect(pluginHostRow(gone, findPlugin(hostPlugins([gone]), subject)!, undefined)).toEqual({
      kind: "offline",
    });
  });

  it("places a listing that is installed nowhere", () => {
    const nowhere = { listingId: "acme/new", source: "acme/new", copies: [] };
    expect(pluginHostRow(box, nowhere, undefined)).toEqual({ kind: "installable", retry: false });
  });
});

describe("directoryHost", () => {
  it("reads through the shown host, or the first connected one that can", () => {
    const old = pluginHost("old", [], { installs: { listings: false, sources: true } });
    expect(directoryHost([away, old, laptop], { kind: "all" })?.serverId).toBe("laptop");
    expect(directoryHost([laptop, desk], { kind: "host", host: desk })?.serverId).toBe("desk");
    expect(directoryHost([away, desk], { kind: "host", host: away })?.serverId).toBe("desk");
    expect(directoryHost([away], { kind: "all" })).toBeUndefined();
  });
});

describe("directoryHosts", () => {
  it("reads through every connected host that can", () => {
    const old = pluginHost("old", [], { installs: { listings: false, sources: true } });
    expect(names(directoryHosts([away, old, laptop, desk]))).toEqual(["laptop", "desk"]);
  });
});

describe("findPlugin", () => {
  const on = (serverId: string, pluginId: string) =>
    ({ kind: "installed", serverId, pluginId }) as const;

  it("finds every host's copy, whichever host the link names", () => {
    expect(copyNames(findPlugin(hostPlugins(hosts), on("desk", "acme/notes"))!.copies)).toEqual([
      "laptop",
      "desk",
    ]);
    expect(copyNames(findPlugin(hostPlugins(hosts), on("box", "acme/notes"))!.copies)).toEqual([
      "laptop",
      "desk",
    ]);
  });

  it("finds a listing's plugin once it is installed", () => {
    expect(findPlugin(hostPlugins(hosts), { kind: "listing", listingId: "acme/timer" })?.id).toBe(
      "acme/timer",
    );
    expect(
      findPlugin(hostPlugins(hosts), { kind: "listing", listingId: "acme/new" }),
    ).toBeUndefined();
  });

  it("falls back to what the linked host had before it went offline", () => {
    const gone = pluginHost("gone", [copyOf(localPlugin("draft"))], { state: "offline" });
    expect(copyNames(findPlugin(hostPlugins([laptop, gone]), on("gone", "draft"))!.copies)).toEqual(
      ["gone"],
    );
    expect(findPlugin(hostPlugins([laptop, gone]), on("laptop", "draft"))).toBeUndefined();
  });
});

describe("describeHostFailures", () => {
  const failures = [
    { serverId: "laptop", error: "Out of disk space" },
    { serverId: "desk", error: "Network unreachable" },
    { serverId: "box", error: "Out of disk space" },
  ];

  it("names every host that failed, once per reason", () => {
    expect(describeHostFailures(failures, [laptop, desk, box])).toBe(
      `${laptop.label}, ${box.label}: Out of disk space\n${desk.label}: Network unreachable`,
    );
  });

  it("leaves the host out when it is the only one shown", () => {
    expect(describeHostFailures(failures.slice(0, 1), [laptop])).toBe("Out of disk space");
  });
});

describe("a host whose plugins this account cannot change", () => {
  /** Its copy of a plugin that has a newer version, as this account reads it. */
  const outdatedNotes = (canManage: boolean) =>
    pluginCopy(listedPlugin("acme/notes"), [updateFor("acme/notes")], undefined, canManage);
  const theirs = pluginHost("theirs", [outdatedNotes(false)], { canManage: false });
  const mine = pluginHost("mine", [copyOf(listedPlugin("acme/timer"))]);

  it("still lists its plugins, with no update to apply", () => {
    const [notes] = pluginsAcrossHosts([theirs]);
    expect(notes).toMatchObject({ id: "acme/notes", outdated: [] });
  });

  it("offers no install there", () => {
    expect(pluginsOnOtherHosts(pluginsAcrossHosts([theirs, mine]), theirs)).toEqual([]);
  });

  it("says what is in the way rather than asking for a host update", () => {
    expect(installHostState(theirs, { source: "npm:timer" }, undefined)).toBe("permission");
    expect(installHostState(mine, {}, undefined)).toBe("local");
  });

  it("updates only the manageable copy of a plugin both hosts have", () => {
    const both = [theirs, pluginHost("mine", [outdatedNotes(true)])];

    expect(copyNames(plugin("acme/notes", both).outdated)).toEqual(["mine"]);
    expect(pluginHostRow(theirs, plugin("acme/notes", both), undefined)).toMatchObject({
      state: "enabled",
    });
  });

  it("reads the directory through a host this account can manage, or through none", () => {
    expect(directoryHost([theirs, mine], { kind: "all" })).toBe(mine);
    expect(directoryHost([theirs, mine], { kind: "host", host: theirs })).toBe(mine);
    expect(directoryHost([theirs], { kind: "host", host: theirs })).toBeUndefined();
    expect(directoryHosts([theirs, mine])).toEqual([mine]);
  });
});
