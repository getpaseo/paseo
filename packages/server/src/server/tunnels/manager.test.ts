import { Writable } from "node:stream";
import pino from "pino";
import { describe, expect, it } from "vitest";
import type { TunnelEvent, TunnelProviderStatus, TunnelTarget } from "@getpaseo/plugin/server";
import { TunnelError, TunnelManager, type TunnelManagerEvent } from "./manager.js";

function createFakeProvider(options: {
  id: string;
  pluginId: string;
  label?: string;
  status?: () => Promise<TunnelProviderStatus>;
  onOpen?: (
    exposureId: string,
    target: TunnelTarget,
    callbacks: {
      onEvent(event: TunnelEvent): void;
      onClosed(error?: string): void;
    },
  ) => { close(): Promise<void> };
}) {
  const closedExposures: string[] = [];
  const provider = {
    id: options.id,
    pluginId: options.pluginId,
    label: options.label ?? options.id,
    status: options.status ?? (async () => ({ status: "available" as const, detail: "ready" })),
    open(
      exposureId: string,
      target: TunnelTarget,
      callbacks: {
        onEvent(event: TunnelEvent): void;
        onClosed(error?: string): void;
      },
    ) {
      if (options.onOpen) return options.onOpen(exposureId, target, callbacks);
      queueMicrotask(() => {
        callbacks.onEvent({ type: "connecting" });
        callbacks.onEvent({
          type: "ready",
          url: `https://${target.slug ?? exposureId}.example.test`,
          stability: "ephemeral",
        });
      });
      return {
        async close() {
          closedExposures.push(exposureId);
          callbacks.onEvent({ type: "closed", reason: "requested" });
          callbacks.onClosed();
        },
      };
    },
  };
  return { provider, closedExposures };
}

describe("TunnelManager", () => {
  it("lists providers with probed availability and isolates per-provider status failures", async () => {
    const manager = new TunnelManager();
    manager.registerProvider(
      createFakeProvider({
        id: "alpha",
        pluginId: "plugin-a",
        label: "Alpha",
        status: async () => ({ status: "available", detail: "v1.2.3" }),
      }).provider,
    );
    manager.registerProvider(
      createFakeProvider({
        id: "beta",
        pluginId: "plugin-b",
        label: "Beta",
        status: async () => {
          throw new Error("CLI probe crashed");
        },
      }).provider,
    );

    const providers = await manager.listProviders();
    expect(providers).toEqual([
      {
        id: "alpha",
        pluginId: "plugin-a",
        label: "Alpha",
        availability: { status: "available", detail: "v1.2.3" },
      },
      {
        id: "beta",
        pluginId: "plugin-b",
        label: "Beta",
        availability: { status: "unavailable", reason: "CLI probe crashed" },
      },
    ]);
  });

  it("tracks lifecycle transitions from connecting to ready to closed and removes closed exposures", async () => {
    const manager = new TunnelManager();
    const { provider, closedExposures } = createFakeProvider({
      id: "demo",
      pluginId: "demo-plugin",
    });
    manager.registerProvider(provider);

    const events: TunnelManagerEvent[] = [];
    const unsubscribe = manager.subscribe((event) => events.push(event));

    const exposure = await manager.expose({
      id: "exp-1",
      providerId: "demo",
      host: "127.0.0.1",
      port: 4321,
      label: "External MCP",
      slug: "mcp",
    });

    expect(exposure.state).toBe("ready");
    expect(exposure.url).toBe("https://mcp.example.test");
    expect(exposure.stability).toBe("ephemeral");
    expect(manager.listExposures()).toHaveLength(1);

    await expect(manager.close("exp-1")).resolves.toBe(true);
    await expect(manager.close("exp-1")).resolves.toBe(false);
    expect(closedExposures).toEqual(["exp-1"]);
    expect(manager.listExposures()).toEqual([]);

    const states = events
      .filter((event) => event.type === "exposure.changed")
      .map((event) => event.exposure.state);
    expect(states).toEqual(["connecting", "ready", "closed"]);
    unsubscribe();
  });

  it("tears down active exposures when the owning plugin is unregistered or on closeAll", async () => {
    const manager = new TunnelManager();
    const first = createFakeProvider({ id: "p1", pluginId: "plugin-1" });
    const second = createFakeProvider({ id: "p2", pluginId: "plugin-2" });
    manager.registerProvider(first.provider);
    manager.registerProvider(second.provider);

    await manager.expose({ id: "e1", providerId: "p1", host: "127.0.0.1", port: 3001 });
    await manager.expose({ id: "e2", providerId: "p2", host: "127.0.0.1", port: 3002 });

    await manager.unregisterPlugin("plugin-1");
    expect(first.closedExposures).toEqual(["e1"]);
    expect(manager.listExposures().map((entry) => entry.id)).toEqual(["e2"]);

    await manager.closeAll();
    expect(second.closedExposures).toEqual(["e2"]);
    expect(manager.listExposures()).toEqual([]);
  });

  it("rejects expose when provider fails before ready and leaves no leaked exposure", async () => {
    const manager = new TunnelManager();
    manager.registerProvider(
      createFakeProvider({
        id: "failing",
        pluginId: "failing-plugin",
        onOpen(_exposureId, _target, callbacks) {
          queueMicrotask(() => {
            callbacks.onClosed("All 3 Funnel ports are in use");
          });
          return { close: async () => undefined };
        },
      }).provider,
    );

    await expect(
      manager.expose({ providerId: "failing", host: "127.0.0.1", port: 8080 }),
    ).rejects.toMatchObject({
      code: "open_failed",
      message: "All 3 Funnel ports are in use",
    });
    expect(manager.listExposures()).toEqual([]);
  });

  it("ends a tunnel that fails to open in the error state and logs why", async () => {
    const logLines: Array<{ level: number; msg: string; providerId?: string; error?: string }> = [];
    const logger = pino(
      { level: "info" },
      new Writable({
        write(chunk, _encoding, done) {
          logLines.push(JSON.parse(String(chunk)));
          done();
        },
      }),
    );
    const manager = new TunnelManager({ logger });
    manager.registerProvider(
      createFakeProvider({
        id: "cloudflared",
        pluginId: "cloudflared-tunnel",
        onOpen(_exposureId, _target, callbacks) {
          queueMicrotask(() => {
            callbacks.onEvent({ type: "connecting" });
            callbacks.onClosed("cloudflared is not installed or not on PATH.");
          });
          return { close: async () => undefined };
        },
      }).provider,
    );
    const events: TunnelManagerEvent[] = [];
    manager.subscribe((event) => events.push(event));

    await expect(
      manager.expose({ id: "exp-missing", providerId: "cloudflared", host: "127.0.0.1", port: 80 }),
    ).rejects.toMatchObject({ code: "open_failed" });

    const last = events.findLast((event) => event.type === "exposure.changed");
    expect(last).toMatchObject({
      exposure: {
        id: "exp-missing",
        state: "error",
        error: "cloudflared is not installed or not on PATH.",
      },
    });
    expect(manager.getExposure("exp-missing")).toBeNull();
    expect(logLines).toContainEqual(
      expect.objectContaining({
        level: 40,
        providerId: "cloudflared",
        exposureId: "exp-missing",
        error: "cloudflared is not installed or not on PATH.",
        msg: "Tunnel failed",
      }),
    );
  });

  it("ends a tunnel the provider closes on its own in the error state", async () => {
    let closeFromProvider: (() => void) | null = null;
    const manager = new TunnelManager();
    manager.registerProvider(
      createFakeProvider({
        id: "exits",
        pluginId: "exits-plugin",
        onOpen(_exposureId, _target, callbacks) {
          queueMicrotask(() => callbacks.onEvent({ type: "ready", url: "https://exits.test" }));
          closeFromProvider = () => {
            callbacks.onEvent({ type: "closed" });
            callbacks.onClosed();
          };
          return { close: async () => undefined };
        },
      }).provider,
    );
    const events: TunnelManagerEvent[] = [];
    manager.subscribe((event) => events.push(event));

    await manager.expose({ id: "exp-exits", providerId: "exits", host: "127.0.0.1", port: 80 });
    closeFromProvider?.();

    expect(events.findLast((event) => event.type === "exposure.changed")).toMatchObject({
      exposure: { state: "error", error: "The tunnel provider closed the tunnel" },
    });
  });

  it("ends a tunnel the host closes in the closed state, even after a recoverable error", async () => {
    const manager = new TunnelManager();
    let reportError: (() => void) | null = null;
    manager.registerProvider(
      createFakeProvider({
        id: "flaky",
        pluginId: "flaky-plugin",
        onOpen(_exposureId, _target, callbacks) {
          queueMicrotask(() => {
            callbacks.onEvent({ type: "ready", url: "https://flaky.example.test" });
          });
          reportError = () =>
            callbacks.onEvent({ type: "error", message: "lost edge", recoverable: true });
          return {
            async close() {
              callbacks.onEvent({ type: "closed", reason: "requested" });
              callbacks.onClosed();
            },
          };
        },
      }).provider,
    );
    const events: TunnelManagerEvent[] = [];
    manager.subscribe((event) => events.push(event));

    await manager.expose({ id: "exp-flaky", providerId: "flaky", host: "127.0.0.1", port: 80 });
    reportError?.();
    await manager.close("exp-flaky");

    const states = events
      .filter((event) => event.type === "exposure.changed")
      .map((event) => event.exposure.state);
    expect(states).toEqual(["connecting", "ready", "error", "closed"]);
  });

  it("rejects duplicate provider IDs and invalid targets", async () => {
    const manager = new TunnelManager();
    manager.registerProvider(createFakeProvider({ id: "dup", pluginId: "p1" }).provider);
    expect(() =>
      manager.registerProvider(createFakeProvider({ id: "dup", pluginId: "p2" }).provider),
    ).toThrow(TunnelError);

    await expect(
      manager.expose({ providerId: "missing", host: "127.0.0.1", port: 8080 }),
    ).rejects.toMatchObject({ code: "provider_not_found" });

    await expect(
      manager.expose({ providerId: "dup", host: "127.0.0.1", port: 0 }),
    ).rejects.toMatchObject({ code: "invalid_target" });

    for (const badHost of [
      "",
      "   ",
      "127.0.0.1:8080",
      "localhost:3000",
      "http://127.0.0.1",
      "127.0.0.1/path",
      "127.0.0.1?q=1",
      "127.0.0.1#frag",
      "user@127.0.0.1",
      "local host",
      "[::1]:8080",
      "[not-an-ip]",
    ]) {
      await expect(
        manager.expose({ providerId: "dup", host: badHost, port: 8080 }),
      ).rejects.toMatchObject({ code: "invalid_target" });
    }

    const ipv6 = await manager.expose({ id: "exp-v6", providerId: "dup", host: "::1", port: 8080 });
    expect(ipv6.target.host).toBe("::1");
    await manager.close("exp-v6");
  });

  it("returns empty arrays when no providers or exposures are registered", async () => {
    const manager = new TunnelManager();
    await expect(manager.listProviders()).resolves.toEqual([]);
    expect(manager.listExposures()).toEqual([]);
  });

  it("sorts providers by localeCompare order and preserves optional metadata and signal forwarding", async () => {
    const manager = new TunnelManager();
    const controller = new AbortController();
    const seenSignals: Array<AbortSignal | undefined> = [];

    const specs = [
      { id: "zeta", pluginId: "p-z", description: "Zeta provider", docsUrl: "https://zeta.test" },
      { id: "Alpha", pluginId: "p-A" },
      { id: "alpha", pluginId: "p-a", description: "Lowercase alpha" },
      { id: "beta-10", pluginId: "p-b10" },
      { id: "beta-2", pluginId: "p-b2", docsUrl: "https://beta2.test" },
      { id: "éclair", pluginId: "p-e1" },
      { id: "eclair", pluginId: "p-e0" },
    ];

    for (const spec of specs) {
      const { provider } = createFakeProvider({
        id: spec.id,
        pluginId: spec.pluginId,
        label: `Label ${spec.id}`,
        status: async () => ({ status: "available", detail: spec.id }),
      });
      manager.registerProvider({
        ...provider,
        ...(spec.description !== undefined ? { description: spec.description } : {}),
        ...(spec.docsUrl !== undefined ? { docsUrl: spec.docsUrl } : {}),
        status: async (options) => {
          seenSignals.push(options?.signal);
          return { status: "available", detail: spec.id };
        },
      });
    }

    const actual = await manager.listProviders({ signal: controller.signal });
    const expectedIds = specs.map((spec) => spec.id).sort((a, b) => a.localeCompare(b));

    expect(actual.map((item) => item.id)).toEqual(expectedIds);
    expect(seenSignals).toHaveLength(specs.length);
    for (const signal of seenSignals) {
      expect(signal).toBe(controller.signal);
    }

    const byId = new Map(actual.map((item) => [item.id, item]));
    expect(byId.get("zeta")).toMatchObject({
      description: "Zeta provider",
      docsUrl: "https://zeta.test",
    });
    expect("description" in byId.get("Alpha")!).toBe(false);
    expect("docsUrl" in byId.get("Alpha")!).toBe(false);
    expect(byId.get("alpha")?.description).toBe("Lowercase alpha");
    expect(byId.get("beta-2")?.docsUrl).toBe("https://beta2.test");
  });

  it("sorts exposures by createdAt with deterministic localeCompare id tie-breaking", async () => {
    const entries = [
      { id: "exp-z", createdAt: "2026-06-01T10:00:02.000Z" },
      { id: "exp-b", createdAt: "2026-06-01T10:00:01.000Z" },
      { id: "exp-A", createdAt: "2026-06-01T10:00:01.000Z" },
      { id: "exp-a", createdAt: "2026-06-01T10:00:01.000Z" },
      { id: "exp-first", createdAt: "2026-06-01T10:00:00.000Z" },
      { id: "exp-éclair", createdAt: "2026-06-01T10:00:01.000Z" },
      { id: "exp-eclair", createdAt: "2026-06-01T10:00:02.000Z" },
    ];
    let currentTime = entries[0]!.createdAt;
    const manager = new TunnelManager({
      now: () => new Date(currentTime),
    });
    manager.registerProvider(
      createFakeProvider({
        id: "demo",
        pluginId: "demo-plugin",
        onOpen: () => ({ close: async () => undefined }),
      }).provider,
    );

    for (let i = 0; i < entries.length; i += 1) {
      currentTime = entries[i]!.createdAt;
      await manager.expose({
        id: entries[i]!.id,
        providerId: "demo",
        host: "127.0.0.1",
        port: 4000 + i,
        waitForReady: false,
      });
    }

    const listed = manager.listExposures();
    const expected = [...listed].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );

    expect(listed).toEqual(expected);
    expect(listed[0]?.id).toBe("exp-first");

    // Verify exact order of the 4 tied exposures at 10:00:01.000Z
    const tiedAtOneSecond = listed
      .filter((item) => item.createdAt === "2026-06-01T10:00:01.000Z")
      .map((item) => item.id);
    expect(tiedAtOneSecond).toEqual(
      ["exp-b", "exp-A", "exp-a", "exp-éclair"].sort((a, b) => a.localeCompare(b)),
    );

    await manager.closeAll();
  });

  it("isolates returned exposures from caller mutations via cloning", async () => {
    const manager = new TunnelManager({
      now: () => new Date("2026-06-01T12:00:00.000Z"),
    });
    manager.registerProvider(createFakeProvider({ id: "demo", pluginId: "demo-plugin" }).provider);

    await manager.expose({
      id: "exp-iso",
      providerId: "demo",
      host: "127.0.0.1",
      port: 8080,
      label: "Original Label",
      slug: "orig",
    });

    const firstList = manager.listExposures();
    expect(firstList).toHaveLength(1);
    const mutated = firstList[0]!;
    mutated.state = "error";
    mutated.error = "tampered";
    mutated.target.host = "0.0.0.0";
    mutated.target.port = 9999;
    mutated.target.label = "Tampered Label";

    const secondList = manager.listExposures();
    expect(secondList[0]).not.toBe(mutated);
    expect(secondList[0]?.target).not.toBe(mutated.target);
    expect(secondList[0]).toMatchObject({
      id: "exp-iso",
      state: "ready",
      error: null,
      target: {
        host: "127.0.0.1",
        port: 8080,
        label: "Original Label",
        slug: "orig",
      },
    });

    const single = manager.getExposure("exp-iso");
    expect(single).toEqual(secondList[0]);
    expect(single).not.toBe(secondList[0]);
    expect(single?.target).not.toBe(secondList[0]?.target);

    await manager.closeAll();
  });

  it("keeps cached provider and exposure order consistent across mutations and status transitions", async () => {
    let currentTime = "2026-06-01T10:00:01.000Z";
    const manager = new TunnelManager({
      now: () => new Date(currentTime),
    });

    const pB = createFakeProvider({ id: "prov-b", pluginId: "plug-1" });
    const pA = createFakeProvider({ id: "prov-a", pluginId: "plug-2" });
    const pC = createFakeProvider({ id: "prov-c", pluginId: "plug-1" });

    manager.registerProvider(pB.provider);
    expect((await manager.listProviders()).map((p) => p.id)).toEqual(["prov-b"]);

    manager.registerProvider(pA.provider);
    expect((await manager.listProviders()).map((p) => p.id)).toEqual(["prov-a", "prov-b"]);

    await manager.syncPluginProviders("plug-1", [pC.provider]);
    expect((await manager.listProviders()).map((p) => p.id)).toEqual(["prov-a", "prov-c"]);

    // Prime exposures cache, then add an earlier exposure and verify re-ordering
    await manager.expose({
      id: "tun_002",
      providerId: "prov-a",
      host: "127.0.0.1",
      port: 3001,
      waitForReady: false,
    });
    expect(manager.listExposures().map((e) => e.id)).toEqual(["tun_002"]);

    currentTime = "2026-06-01T10:00:00.000Z";
    const readyExposure = await manager.expose({
      id: "tun-001",
      providerId: "prov-c",
      host: "127.0.0.1",
      port: 3002,
      waitForReady: true,
    });
    expect(readyExposure.state).toBe("ready");
    expect(manager.listExposures().map((e) => [e.id, e.state])).toEqual([
      ["tun-001", "ready"],
      ["tun_002", "ready"],
    ]);

    // Same-timestamp underscore vs hyphen vs digit tie-breaking must match localeCompare
    currentTime = "2026-06-01T10:00:00.000Z";
    for (const id of ["tun_a", "tun-a", "tun0", "tun_0", "tunA"]) {
      await manager.expose({
        id,
        providerId: "prov-a",
        host: "127.0.0.1",
        port: 3010,
        waitForReady: false,
      });
    }
    const listed = manager.listExposures();
    const expected = [...listed].sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id),
    );
    expect(listed).toEqual(expected);

    await manager.close("tun-001");
    expect(manager.listExposures().some((e) => e.id === "tun-001")).toBe(false);

    await manager.unregisterProvider("prov-a");
    expect((await manager.listProviders()).map((p) => p.id)).toEqual(["prov-c"]);
    expect(manager.listExposures()).toEqual([]);
  });
});
