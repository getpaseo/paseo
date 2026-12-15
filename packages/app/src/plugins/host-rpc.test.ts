import { describe, expect, it } from "vitest";
import { createPluginHostRouting } from "./host-rpc";

function scenario() {
  const calls: string[] = [];
  const invoke = (serverId: string) => async (method: string, input: unknown) => {
    calls.push(`${serverId}:${method}:${JSON.stringify(input)}`);
    return serverId;
  };
  const installations = [
    { id: "dictation", serverId: "remote", invoke: invoke("remote") },
    { id: "dictation", serverId: "laptop", invoke: invoke("laptop") },
    { id: "dictation", serverId: "offline", invoke: invoke("offline") },
    { id: "other", serverId: "bare", invoke: invoke("bare") },
  ];
  const hosts = [
    { serverId: "remote", label: "Remote", status: "online" },
    { serverId: "laptop", label: "Laptop", status: "online" },
    { serverId: "offline", label: "Offline", status: "offline" },
    { serverId: "bare", label: "Bare", status: "online" },
  ];
  const routing = createPluginHostRouting(installations[0], {
    getInstallations: () => installations,
    getHosts: () => hosts,
    getThisDeviceServerId: () => "laptop",
  });
  return { calls, routing };
}

describe("createPluginHostRouting", () => {
  it("lists only hosts where the same plugin id is installed", () => {
    expect(scenario().routing.hosts()).toEqual([
      { id: "remote", label: "Remote", connected: true, isThisDevice: false },
      { id: "laptop", label: "Laptop", connected: true, isThisDevice: true },
      { id: "offline", label: "Offline", connected: false, isThisDevice: false },
    ]);
  });

  it("keeps the installation's own host as the default target", async () => {
    const { calls, routing } = scenario();
    await routing.resolveInvoke(undefined)("ping", { n: 1 });
    await routing.resolveInvoke("remote")("ping", { n: 2 });
    expect(calls).toEqual(['remote:ping:{"n":1}', 'remote:ping:{"n":2}']);
  });

  it("routes to the same plugin on another connected host", async () => {
    const { calls, routing } = scenario();
    await expect(routing.resolveInvoke("laptop")("transcribe", { a: 1 })).resolves.toBe("laptop");
    expect(calls).toEqual(['laptop:transcribe:{"a":1}']);
  });

  it("rejects a host without the plugin installed", () => {
    expect(() => scenario().routing.resolveInvoke("bare")).toThrow(
      "Plugin dictation is not installed on Paseo host: bare",
    );
    expect(() => scenario().routing.resolveInvoke("missing")).toThrow(
      "Plugin dictation is not installed on Paseo host: missing",
    );
  });

  it("rejects a disconnected host", () => {
    expect(() => scenario().routing.resolveInvoke("offline")).toThrow(
      "Paseo host is disconnected: offline",
    );
  });
});
