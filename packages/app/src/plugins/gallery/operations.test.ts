import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { PluginListItem } from "@getpaseo/protocol/messages";
import { daemonConfigQueryKey } from "@/data/daemon-config";
import { pluginListQueryKey, pluginUpdatesQueryKey } from "@/plugins/plugin-list";
import {
  changePlugin,
  dismissFailedOperation,
  getPluginRun,
  IDLE_PLUGIN_RUN,
  installPlugins,
  installSource,
  removePlugin,
  updatePlugins,
  type PluginHostAccess,
} from "./operations";
import { listedPlugin, updateFor } from "./plugin-hosts.fixtures";

type HostClient = NonNullable<ReturnType<PluginHostAccess["getClient"]>>;

/** A host that keeps its plugins in memory. `fail` makes every request answer with that error. */
class FakeHost implements HostClient {
  readonly plugins = new Map<string, PluginListItem>();
  pluginsEnabled = true;
  fail: string | null = null;
  private gate: Promise<void> = Promise.resolve();

  constructor(...installed: PluginListItem[]) {
    for (const plugin of installed) this.plugins.set(plugin.id, plugin);
  }

  /** Holds every answer until the returned function is called. */
  hold(): () => void {
    let release = () => {};
    this.gate = new Promise((resolve) => {
      release = resolve;
    });
    return release;
  }

  private async answer() {
    await this.gate;
    if (this.fail) throw new Error(this.fail);
  }

  private async write(plugin: PluginListItem) {
    await this.answer();
    this.plugins.set(plugin.id, plugin);
    return plugin;
  }

  installPluginSource: HostClient["installPluginSource"] = ({ source }) =>
    this.write(listedPlugin(source));

  enablePlugin: HostClient["enablePlugin"] = (id) =>
    this.write({ ...this.plugins.get(id)!, enabled: true });

  disablePlugin: HostClient["disablePlugin"] = (id) =>
    this.write({ ...this.plugins.get(id)!, enabled: false });

  reloadPlugin: HostClient["reloadPlugin"] = (id) => this.write(this.plugins.get(id)!);

  setPluginRequired: HostClient["setPluginRequired"] = (id, required) =>
    this.write({ ...this.plugins.get(id)!, required });

  removePlugin: HostClient["removePlugin"] = async (id) => {
    await this.answer();
    this.plugins.delete(id);
  };

  applyPluginUpdates: HostClient["applyPluginUpdates"] = async (proposals) => {
    await this.answer();
    return proposals.map(({ id, expected }) => {
      const installed = this.plugins.get(id);
      if (installed?.installation?.currentRevision !== expected.revision)
        return { id, outcome: "error" as const, error: "Changed since it was reviewed" };
      const plugin = listedPlugin(id, {
        installation: { ...installed.installation, currentRevision: "1.1.0" },
      });
      this.plugins.set(id, plugin);
      return { id, outcome: "updated" as const, plugin };
    });
  };

  patchDaemonConfig: HostClient["patchDaemonConfig"] = async (patch) => {
    await this.answer();
    this.pluginsEnabled = patch.pluginsEnabled ?? this.pluginsEnabled;
    return {
      requestId: "1",
      config: { pluginsEnabled: this.pluginsEnabled } as Awaited<
        ReturnType<HostClient["patchDaemonConfig"]>
      >["config"],
    };
  };
}

function connect(clients: Record<string, FakeHost>) {
  const queryClient = new QueryClient();
  for (const [serverId, client] of Object.entries(clients))
    queryClient.setQueryData(pluginListQueryKey(serverId), [...client.plugins.values()]);
  const access: PluginHostAccess = {
    queryClient,
    getClient: (serverId) => clients[serverId] ?? null,
  };
  const listed = (serverId: string) =>
    (queryClient.getQueryData<PluginListItem[]>(pluginListQueryKey(serverId)) ?? []).map(
      (plugin) => plugin.id,
    );
  return { access, queryClient, listed };
}

const on = (serverId: string) => ({ serverId, enablePlugins: false });
const listing = (id: string) => ({ source: id, subject: id });

describe("installPlugins", () => {
  it("installs on every host at once and counts them as they finish", async () => {
    const [first, second] = [new FakeHost(), new FakeHost()];
    const { access, listed } = connect({ first, second });
    const release = second.hold();

    const installing = installPlugins(access, {
      plugins: [listing("acme/together")],
      hosts: [on("first"), on("second")],
    });
    expect(getPluginRun("acme/together").progress).toEqual({ kind: "install", done: 0, total: 2 });
    await expect.poll(() => listed("first")).toEqual(["acme/together"]);
    expect(getPluginRun("acme/together").progress).toEqual({ kind: "install", done: 1, total: 2 });
    expect([...getPluginRun("acme/together").hosts.keys()]).toEqual(["second"]);

    release();
    await installing;
    expect(listed("second")).toEqual(["acme/together"]);
    expect(getPluginRun("acme/together")).toBe(IDLE_PLUGIN_RUN);
  });

  it("keeps a host's failure for its row and reports it beside the hosts that worked", async () => {
    const [good, bad] = [new FakeHost(), new FakeHost()];
    bad.fail = "No space left on device";
    const { access, listed } = connect({ good, bad });

    const outcomes = await installPlugins(access, {
      plugins: [listing("acme/partial")],
      hosts: [on("bad"), on("good"), on("unplugged")],
    });

    expect(outcomes.map(({ serverId, status }) => [serverId, status])).toEqual([
      ["bad", "failed"],
      ["good", "done"],
      ["unplugged", "failed"],
    ]);
    expect(listed("good")).toEqual(["acme/partial"]);
    expect(getPluginRun("acme/partial").progress).toBeNull();
    expect(getPluginRun("acme/partial").hosts.get("bad")).toEqual({
      kind: "install",
      status: "failed",
      error: "No space left on device",
    });

    bad.fail = null;
    await installPlugins(access, { plugins: [listing("acme/partial")], hosts: [on("bad")] });
    dismissFailedOperation("unplugged", "acme/partial");
    expect(listed("bad")).toEqual(["acme/partial"]);
    expect(getPluginRun("acme/partial")).toBe(IDLE_PLUGIN_RUN);
  });

  it("keeps installing the rest after one plugin fails", async () => {
    const host = new FakeHost();
    const install = host.installPluginSource;
    host.installPluginSource = (input) =>
      input.source === "acme/broken" ? Promise.reject(new Error("Bad manifest")) : install(input);
    const { access, listed } = connect({ host });

    const outcomes = await installPlugins(access, {
      plugins: [listing("acme/broken"), listing("acme/works")],
      hosts: [on("host")],
    });

    expect(outcomes.map(({ subject, status }) => [subject, status])).toEqual([
      ["acme/broken", "failed"],
      ["acme/works", "done"],
    ]);
    expect(listed("host")).toEqual(["acme/works"]);
    dismissFailedOperation("host", "acme/broken");
  });

  it("turns plugins on only where the confirmation said it would", async () => {
    const [off, untouched] = [new FakeHost(), new FakeHost()];
    off.pluginsEnabled = false;
    untouched.pluginsEnabled = false;
    const { access, queryClient } = connect({ off, untouched });

    await installPlugins(access, {
      plugins: [listing("acme/switch")],
      hosts: [{ serverId: "off", enablePlugins: true }, on("untouched")],
    });

    expect(off.pluginsEnabled).toBe(true);
    expect(untouched.pluginsEnabled).toBe(false);
    expect(queryClient.getQueryData(daemonConfigQueryKey("off"))).toEqual({ pluginsEnabled: true });
  });

  it("does not start twice on a host that is already installing", async () => {
    const host = new FakeHost();
    const { access } = connect({ host });
    const release = host.hold();
    const request = { plugins: [listing("acme/once")], hosts: [on("host")] };
    const first = installPlugins(access, request);
    expect(await installPlugins(access, request)).toEqual([]);
    release();
    expect(await first).toHaveLength(1);
  });
});

describe("installSource", () => {
  it("answers for every host and leaves no run behind", async () => {
    const [good, bad] = [new FakeHost(), new FakeHost()];
    bad.fail = "No space left on device";
    const { access, listed } = connect({ good, bad });

    const outcomes = await installSource(access, {
      source: "npm:typed",
      hosts: [on("good"), on("bad")],
    });

    expect(outcomes.map(({ serverId, status }) => [serverId, status])).toEqual([
      ["good", "done"],
      ["bad", "failed"],
    ]);
    expect(listed("good")).toEqual(["npm:typed"]);
    expect(getPluginRun("npm:typed")).toBe(IDLE_PLUGIN_RUN);
  });
});

describe("updatePlugins", () => {
  it("updates each host's plugins and keeps the failures to retry", async () => {
    const current = new FakeHost(listedPlugin("acme/a"), listedPlugin("acme/b"));
    const changed = new FakeHost(
      listedPlugin("acme/a", {
        installation: { ...listedPlugin("acme/a").installation!, currentRevision: "0.9.0" },
      }),
    );
    const { access, queryClient } = connect({ current, changed });
    const previews = [updateFor("acme/a"), updateFor("acme/b")];
    queryClient.setQueryData(pluginUpdatesQueryKey("current"), previews);

    const outcomes = await updatePlugins(access, [
      { serverId: "current", proposals: previews.map((preview) => preview.proposal) },
      { serverId: "changed", proposals: [updateFor("acme/a").proposal] },
    ]);

    expect(outcomes.map(({ serverId, subject, status }) => [serverId, subject, status])).toEqual([
      ["current", "acme/a", "done"],
      ["current", "acme/b", "done"],
      ["changed", "acme/a", "failed"],
    ]);
    expect(queryClient.getQueryData(pluginUpdatesQueryKey("current"))).toEqual([]);
    expect(getPluginRun("acme/a").hosts.get("changed")).toMatchObject({
      kind: "update",
      error: "Changed since it was reviewed",
    });
    expect(getPluginRun("acme/b")).toBe(IDLE_PLUGIN_RUN);
    dismissFailedOperation("changed", "acme/a");
  });

  it("fails every update on a host that does not answer", async () => {
    const outcomes = await updatePlugins(connect({}).access, [
      { serverId: "unplugged", proposals: [updateFor("acme/c").proposal] },
    ]);
    expect(outcomes).toMatchObject([{ status: "failed", error: "Plugin host is offline" }]);
    dismissFailedOperation("unplugged", "acme/c");
  });
});

describe("changing a plugin on several hosts", () => {
  it("keeps showing an update while a quicker change starts and ends on another host", async () => {
    const slow = new FakeHost(listedPlugin("acme/overlap"));
    const quick = new FakeHost(listedPlugin("acme/overlap"));
    const { access } = connect({ slow, quick });
    const release = slow.hold();
    const disable = () =>
      changePlugin(access, { pluginId: "acme/overlap", serverIds: ["quick"], change: "disable" });
    const updating = { kind: "update", done: 0, total: 1 };

    const update = updatePlugins(access, [
      { serverId: "slow", proposals: [updateFor("acme/overlap").proposal] },
    ]);
    const disabling = disable();
    expect(getPluginRun("acme/overlap").progress).toEqual(updating);
    await disabling;
    expect(getPluginRun("acme/overlap").progress).toEqual(updating);

    release();
    await update;
    expect(getPluginRun("acme/overlap")).toBe(IDLE_PLUGIN_RUN);
  });

  it("turns it off where it can and says where it could not", async () => {
    const [good, bad] = [
      new FakeHost(listedPlugin("acme/toggle")),
      new FakeHost(listedPlugin("acme/toggle")),
    ];
    bad.fail = "Plugin is required";
    const { access, queryClient } = connect({ good, bad });

    const outcomes = await changePlugin(access, {
      pluginId: "acme/toggle",
      serverIds: ["good", "bad"],
      change: "disable",
    });

    expect(outcomes).toMatchObject([
      { serverId: "good", status: "done" },
      { serverId: "bad", status: "failed", error: "Plugin is required" },
    ]);
    expect(queryClient.getQueryData(pluginListQueryKey("good"))).toMatchObject([
      { enabled: false },
    ]);
    expect(queryClient.getQueryData(pluginListQueryKey("bad"))).toMatchObject([{ enabled: true }]);
    expect(getPluginRun("acme/toggle")).toBe(IDLE_PLUGIN_RUN);
  });

  it("removes it from the chosen hosts only", async () => {
    const [keep, drop] = [
      new FakeHost(listedPlugin("acme/gone")),
      new FakeHost(listedPlugin("acme/gone")),
    ];
    const { access, listed } = connect({ keep, drop });
    await removePlugin(access, { pluginId: "acme/gone", serverIds: ["drop"] });
    expect(listed("drop")).toEqual([]);
    expect(listed("keep")).toEqual(["acme/gone"]);
  });
});
