import { describe, expect, it, vi } from "vitest";
import { DaemonStartService, upsertDesktopDaemonConnection } from "./daemon-start-service";
import { HostRuntimeStore } from "./host-runtime";
import type { DesktopDaemonStatus } from "@/desktop/daemon/desktop-daemon";
import { defaultHostAppearance } from "@/hosts/appearance";
import type { HostConnection, HostProfile } from "@/types/host-connection";

interface RecordedUpsert {
  listenAddress: string;
  serverId: string;
  hostname: string | null;
  prefer?: boolean;
  replaceConnectionId?: string;
}

function createFakeStore(hosts: HostProfile[] = []): {
  store: Pick<
    HostRuntimeStore,
    | "getHosts"
    | "upsertConnectionFromListen"
    | "getDesktopManagedConnectionId"
    | "setDesktopManagedConnectionId"
  >;
  upserts: RecordedUpsert[];
} {
  const upserts: RecordedUpsert[] = [];
  const managedConnectionIds = new Map<string, string>();
  const store = {
    getHosts: () => hosts,
    getDesktopManagedConnectionId: async (serverId: string) =>
      managedConnectionIds.get(serverId) ?? null,
    setDesktopManagedConnectionId: async (serverId: string, connectionId: string) => {
      managedConnectionIds.set(serverId, connectionId);
    },
    upsertConnectionFromListen: async (input: RecordedUpsert) => {
      upserts.push(input);
      return {} as Awaited<ReturnType<HostRuntimeStore["upsertConnectionFromListen"]>>;
    },
  };
  return { store, upserts };
}

function makeStatus(overrides: Partial<DesktopDaemonStatus> = {}): DesktopDaemonStatus {
  return {
    serverId: "srv_desktop",
    status: "running",
    listen: "127.0.0.1:6767",
    hostname: "desktop",
    pid: 1234,
    home: "/home",
    version: "0.0.0",
    desktopManaged: true,
    ownedByDesktop: true,
    startedAt: "2026-01-01T00:00:00.000Z",
    error: null,
    ...overrides,
  };
}

function makeRelayOnlyHost(serverId: string): HostProfile {
  return {
    serverId,
    label: "Relay host",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [
      {
        id: "relay:relay.example.com",
        type: "relay",
        relayEndpoint: "relay.example.com",
        daemonPublicKeyB64: "public-key",
      },
    ],
    preferredConnectionId: "relay:relay.example.com",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
}

function makeDesktopDirectHost(): HostProfile {
  return {
    ...makeRelayOnlyHost("srv_desktop"),
    connections: [{ id: "direct:localhost:6767", type: "directTcp", endpoint: "localhost:6767" }],
    preferredConnectionId: "direct:localhost:6767",
  };
}

function createTestHostStore(values: Map<string, string>): HostRuntimeStore {
  return new HostRuntimeStore({
    storage: {
      getItem: async (key) => values.get(key) ?? null,
      setItem: async (key, value) => void values.set(key, value),
      removeItem: async (key) => void values.delete(key),
    },
    deps: {
      createClient: () => {
        throw new Error("unused");
      },
      connectToDaemon: async () => {
        throw new Error("unused");
      },
      getClientId: async () => "cid_test",
    },
  });
}
describe("DaemonStartService", () => {
  it("reports a daemon that stops during startup without registering an incomplete host", async () => {
    const fake = createFakeStore();
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () =>
        makeStatus({ status: "starting", serverId: "", listen: null }),
      getDesktopDaemonStatus: async () =>
        makeStatus({ status: "stopped", serverId: "", listen: null, pid: null }),
    });

    expect(await service.start()).toEqual({
      ok: false,
      error: "The local daemon stopped before startup completed.",
    });
    expect(service.isRunning()).toBe(false);
    expect(fake.upserts).toEqual([]);
  });

  it("keeps startup pending until a slow daemon becomes ready without restarting it", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeStore();
      const starting = makeStatus({ status: "starting", serverId: "", listen: null });
      const startDesktopDaemon = vi.fn(async () => starting);
      const getDesktopDaemonStatus = vi
        .fn()
        .mockResolvedValueOnce(starting)
        .mockResolvedValueOnce(makeStatus());
      const service = new DaemonStartService({
        store: fake.store,
        startDesktopDaemon,
        getDesktopDaemonStatus,
      });
      const result = service.start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(service.isRunning()).toBe(true);
      expect(service.getLastError()).toBeNull();
      expect(fake.upserts).toEqual([]);
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toEqual({ ok: true });
      expect(startDesktopDaemon).toHaveBeenCalledTimes(1);
      expect(fake.upserts).toEqual([
        { listenAddress: "127.0.0.1:6767", serverId: "srv_desktop", hostname: "desktop" },
      ]);
      expect(service.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("shows the daemon error if it exits while startup is pending", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeStore();
      const service = new DaemonStartService({
        store: fake.store,
        startDesktopDaemon: async () => makeStatus({ status: "starting", serverId: "" }),
        getDesktopDaemonStatus: async () =>
          makeStatus({ status: "errored", error: "provider startup failed" }),
      });
      const result = service.start();
      await vi.advanceTimersByTimeAsync(1000);
      expect(await result).toEqual({ ok: false, error: "provider startup failed" });
      expect(fake.upserts).toEqual([]);
      expect(service.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds the readiness wait and leaves a retryable error", async () => {
    vi.useFakeTimers();
    try {
      const fake = createFakeStore();
      const starting = makeStatus({ status: "starting", serverId: "" });
      const service = new DaemonStartService({
        store: fake.store,
        startDesktopDaemon: async () => starting,
        getDesktopDaemonStatus: async () => starting,
      });
      const result = service.start();
      await vi.advanceTimersByTimeAsync(120000);
      expect(await result).toEqual({
        ok: false,
        error: "The local daemon is still starting. Wait a moment and retry.",
      });
      expect(fake.upserts).toEqual([]);
      expect(service.isRunning()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("upserts the connection on a successful daemon start", async () => {
    const fake = createFakeStore();
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => makeStatus(),
    });

    const result = await service.start();

    expect(result).toEqual({ ok: true });
    expect(fake.upserts).toEqual([
      { listenAddress: "127.0.0.1:6767", serverId: "srv_desktop", hostname: "desktop" },
    ]);
    expect(service.getLastError()).toBeNull();
    expect(service.isRunning()).toBe(false);
  });

  it("reports lastError after a missing listen address and clears running state when done", async () => {
    const fake = createFakeStore();
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => makeStatus({ listen: null }),
    });

    const result = await service.start();

    expect(result).toEqual({
      ok: false,
      error: "Desktop daemon did not return a listen address.",
    });
    expect(service.getLastError()).toBe("Desktop daemon did not return a listen address.");
    expect(service.isRunning()).toBe(false);
    expect(fake.upserts).toEqual([]);
  });

  it("reports lastError when the daemon does not return a server id", async () => {
    const fake = createFakeStore();
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => makeStatus({ serverId: "" }),
    });

    const result = await service.start();

    expect(result).toEqual({ ok: false, error: "Desktop daemon did not return a server id." });
    expect(service.getLastError()).toBe("Desktop daemon did not return a server id.");
    expect(fake.upserts).toEqual([]);
  });

  it("reports lastError when the listen address is unsupported", async () => {
    const fake = createFakeStore();
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => makeStatus({ listen: "???" }),
    });

    const result = await service.start();

    expect(result.ok).toBe(false);
    expect(service.getLastError()).toContain("unsupported listen address");
    expect(fake.upserts).toEqual([]);
  });

  it("reports lastError when the underlying start call throws", async () => {
    const fake = createFakeStore();
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => {
        throw new Error("ipc broke");
      },
    });

    const result = await service.start();

    expect(result).toEqual({ ok: false, error: "ipc broke" });
    expect(service.getLastError()).toBe("ipc broke");
  });

  it("clears lastError on retry entry and reports null after subsequent success", async () => {
    const fake = createFakeStore();
    const startMock = vi
      .fn<() => Promise<DesktopDaemonStatus>>()
      .mockRejectedValueOnce(new Error("ipc broke"))
      .mockResolvedValueOnce(makeStatus());
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: () => startMock(),
    });

    const failure = await service.start();
    expect(failure.ok).toBe(false);
    expect(service.getLastError()).toBe("ipc broke");

    const success = await service.start();
    expect(success).toEqual({ ok: true });
    expect(service.getLastError()).toBeNull();
  });

  it("notifies subscribers when isRunning toggles between calls", async () => {
    const fake = createFakeStore();
    let resolveStart: ((value: DesktopDaemonStatus) => void) | undefined;
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: () =>
        new Promise<DesktopDaemonStatus>((resolve) => {
          resolveStart = resolve;
        }),
    });

    const runningSnapshots: boolean[] = [];
    service.subscribe(() => {
      runningSnapshots.push(service.isRunning());
    });

    const startPromise = service.start();
    expect(service.isRunning()).toBe(true);
    expect(runningSnapshots).toEqual([true]);

    resolveStart?.(makeStatus());
    await startPromise;

    expect(service.isRunning()).toBe(false);
    expect(runningSnapshots).toEqual([true, false]);
  });

  it("stays running while deciding whether the managed daemon should start", async () => {
    const fake = createFakeStore();
    let resolveCondition: ((value: boolean) => void) | undefined;
    let daemonStartCount = 0;
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => {
        daemonStartCount += 1;
        return makeStatus();
      },
    });

    const startPromise = service.startIfEnabled({
      shouldStart: () =>
        new Promise<boolean>((resolve) => {
          resolveCondition = resolve;
        }),
    });

    expect(service.isRunning()).toBe(true);
    expect(daemonStartCount).toBe(0);

    resolveCondition?.(true);
    await startPromise;

    expect(service.isRunning()).toBe(false);
    expect(daemonStartCount).toBe(1);
  });

  it("finishes without starting the daemon when management is disabled", async () => {
    const fake = createFakeStore();
    let daemonStartCount = 0;
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => {
        daemonStartCount += 1;
        return makeStatus();
      },
    });

    const result = await service.startIfEnabled({ shouldStart: false });

    expect(result).toEqual({ ok: true });
    expect(service.isRunning()).toBe(false);
    expect(daemonStartCount).toBe(0);
  });

  it("clears the error and notifies subscribers when retry begins", async () => {
    const fake = createFakeStore();
    const startMock = vi
      .fn<() => Promise<DesktopDaemonStatus>>()
      .mockRejectedValueOnce(new Error("ipc broke"))
      .mockResolvedValueOnce(makeStatus());
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: () => startMock(),
    });

    await service.start();
    expect(service.getLastError()).toBe("ipc broke");

    const errorSnapshots: Array<string | null> = [];
    service.subscribe(() => {
      errorSnapshots.push(service.getLastError());
    });

    await service.start();
    expect(errorSnapshots[0]).toBeNull();
    expect(service.getLastError()).toBeNull();
  });

  it("surfaces settings errors through the daemon startup state", async () => {
    const fake = createFakeStore();
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => makeStatus(),
    });

    const result = await service.startIfEnabled({
      shouldStart: async () => {
        throw new Error("settings file unreadable");
      },
    });

    expect(result).toEqual({
      ok: false,
      error: "Failed to evaluate desktop daemon settings: settings file unreadable",
    });
    expect(service.getLastError()).toBe(
      "Failed to evaluate desktop daemon settings: settings file unreadable",
    );
    expect(service.isRunning()).toBe(false);
  });

  it("stops notifying after a subscriber unsubscribes", async () => {
    const fake = createFakeStore();
    let notifications = 0;
    const service = new DaemonStartService({
      store: fake.store,
      startDesktopDaemon: async () => makeStatus({ listen: null }),
    });
    const unsubscribe = service.subscribe(() => {
      notifications += 1;
    });

    await service.start();
    const countAfterFirst = notifications;
    expect(countAfterFirst).toBeGreaterThan(0);

    unsubscribe();
    await service.start();
    expect(notifications).toBe(countAfterFirst);
  });
});

describe("upsertDesktopDaemonConnection", () => {
  it("upserts a valid desktop daemon status", async () => {
    const fake = createFakeStore();

    const result = await upsertDesktopDaemonConnection(fake.store, makeStatus());

    expect(result).toEqual({ ok: true });
    expect(fake.upserts).toEqual([
      { listenAddress: "127.0.0.1:6767", serverId: "srv_desktop", hostname: "desktop" },
    ]);
  });

  it("updates the saved desktop listen connection when the daemon listen address changes", async () => {
    const values = new Map([
      ["@paseo:daemon-registry", JSON.stringify([makeDesktopDirectHost()])],
      ["@paseo:e2e", "1"],
    ]);
    const store = createTestHostStore(values);
    await store.boot();
    await upsertDesktopDaemonConnection(store, makeStatus({ listen: "192.168.1.20:6767" }));
    const host = store.getHosts().find((candidate) => candidate.serverId === "srv_desktop");
    expect(host?.connections.map((c) => c.id)).toEqual(["direct:192.168.1.20:6767"]);
    expect(host?.preferredConnectionId).toBe("direct:192.168.1.20:6767");
  });

  it("keeps a user-managed LAN connection when the desktop refreshes the same listen address", async () => {
    const localhostConnection: HostConnection = {
      id: "direct:localhost:6767",
      type: "directTcp",
      endpoint: "localhost:6767",
    };
    const lanConnection: HostConnection = {
      id: "direct:192.168.1.20:6767",
      type: "directTcp",
      endpoint: "192.168.1.20:6767",
    };
    const initialHost: HostProfile = {
      ...makeDesktopDirectHost(),
      connections: [localhostConnection, lanConnection],
      preferredConnectionId: localhostConnection.id,
    };
    const values = new Map([
      ["@paseo:daemon-registry", JSON.stringify([initialHost])],
      ["@paseo:e2e", "1"],
    ]);
    const store = createTestHostStore(values);
    await store.boot();
    await store.removeConnection("srv_desktop", localhostConnection.id);
    await upsertDesktopDaemonConnection(store, makeStatus({ listen: "localhost:6767" }));
    const host = store.getHosts().find((candidate) => candidate.serverId === "srv_desktop");
    expect(host?.connections.map((c) => c.id)).toEqual(["direct:192.168.1.20:6767"]);
    expect(host?.preferredConnectionId).toBe("direct:192.168.1.20:6767");
  });

  it("keeps following listen changes for the recorded desktop-managed connection", async () => {
    const values = new Map([
      ["@paseo:daemon-registry", JSON.stringify([makeDesktopDirectHost()])],
      ["@paseo:e2e", "1"],
    ]);
    const store = createTestHostStore(values);
    await store.boot();
    await upsertDesktopDaemonConnection(store, makeStatus({ listen: "192.168.1.20:6767" }));
    await upsertDesktopDaemonConnection(store, makeStatus({ listen: "192.168.1.30:6767" }));
    const host = store.getHosts().find((candidate) => candidate.serverId === "srv_desktop");
    expect(host?.connections.map((c) => c.id)).toEqual(["direct:192.168.1.30:6767"]);
    expect(host?.preferredConnectionId).toBe("direct:192.168.1.30:6767");
  });

  it("replaces only the recorded desktop-managed connection while a user LAN route stays preferred", async () => {
    const managedConnection: HostConnection = {
      id: "direct:192.168.1.20:6767",
      type: "directTcp",
      endpoint: "192.168.1.20:6767",
    };
    const lanConnection: HostConnection = {
      id: "direct:10.0.0.5:6767",
      type: "directTcp",
      endpoint: "10.0.0.5:6767",
    };
    const initialHost: HostProfile = {
      ...makeDesktopDirectHost(),
      connections: [managedConnection, lanConnection],
      preferredConnectionId: lanConnection.id,
    };
    const values = new Map([
      ["@paseo:daemon-registry", JSON.stringify([initialHost])],
      ["@paseo:e2e", "1"],
    ]);
    const store = createTestHostStore(values);
    await store.boot();
    await store.setDesktopManagedConnectionId("srv_desktop", managedConnection.id);
    await upsertDesktopDaemonConnection(store, makeStatus({ listen: "192.168.1.30:6767" }));
    const host = store.getHosts().find((candidate) => candidate.serverId === "srv_desktop");
    expect(host?.connections.map((c) => c.id)).toEqual([
      "direct:10.0.0.5:6767",
      "direct:192.168.1.30:6767",
    ]);
    expect(host?.preferredConnectionId).toBe("direct:10.0.0.5:6767");
  });

  it("keeps user connections when the recorded desktop-managed connection was removed", async () => {
    const lanConnection: HostConnection = {
      id: "direct:192.168.1.20:6767",
      type: "directTcp",
      endpoint: "192.168.1.20:6767",
    };
    const initialHost: HostProfile = {
      ...makeDesktopDirectHost(),
      connections: [lanConnection],
      preferredConnectionId: lanConnection.id,
    };
    const values = new Map([
      ["@paseo:daemon-registry", JSON.stringify([initialHost])],
      ["@paseo:e2e", "1"],
    ]);
    const store = createTestHostStore(values);
    await store.boot();
    await store.setDesktopManagedConnectionId("srv_desktop", "direct:localhost:6767");
    await upsertDesktopDaemonConnection(store, makeStatus({ listen: "localhost:6767" }));
    const host = store.getHosts().find((candidate) => candidate.serverId === "srv_desktop");
    expect(host?.connections.map((c) => c.id)).toEqual(["direct:192.168.1.20:6767"]);
    expect(host?.preferredConnectionId).toBe("direct:192.168.1.20:6767");
  });

  it("adds and prefers the owner socket on an upgraded local daemon profile", async () => {
    const legacyDirectHost: HostProfile = {
      ...makeRelayOnlyHost("srv_desktop"),
      connections: [
        {
          id: "direct:127.0.0.1:6767",
          type: "directTcp",
          endpoint: "127.0.0.1:6767",
          useTls: false,
        },
      ],
      preferredConnectionId: "direct:127.0.0.1:6767",
    };
    const fake = createFakeStore([legacyDirectHost]);
    await upsertDesktopDaemonConnection(
      fake.store,
      makeStatus({ ownerEndpoint: "/tmp/owner.sock" }),
    );
    expect(fake.upserts).toEqual([
      {
        listenAddress: "/tmp/owner.sock",
        serverId: "srv_desktop",
        hostname: "desktop",
        prefer: true,
      },
    ]);
  });

  it("switches preference to the owner socket even if it was already saved as a non-preferred connection", async () => {
    const unpreferredOwnerHost: HostProfile = {
      ...makeRelayOnlyHost("srv_desktop"),
      connections: [
        {
          id: "direct:127.0.0.1:6767",
          type: "directTcp",
          endpoint: "127.0.0.1:6767",
          useTls: false,
        },
        {
          id: "socket:/tmp/owner.sock",
          type: "directSocket",
          path: "/tmp/owner.sock",
        },
      ],
      preferredConnectionId: "direct:127.0.0.1:6767",
    };
    const fake = createFakeStore([unpreferredOwnerHost]);
    await upsertDesktopDaemonConnection(
      fake.store,
      makeStatus({ ownerEndpoint: "/tmp/owner.sock" }),
    );
    expect(fake.upserts).toEqual([
      {
        listenAddress: "/tmp/owner.sock",
        serverId: "srv_desktop",
        hostname: "desktop",
        prefer: true,
      },
    ]);
  });

  it("skips upsert when the owner socket is already saved and preferred", async () => {
    const preferredOwnerHost: HostProfile = {
      ...makeRelayOnlyHost("srv_desktop"),
      connections: [
        {
          id: "socket:/tmp/owner.sock",
          type: "directSocket",
          path: "/tmp/owner.sock",
        },
      ],
      preferredConnectionId: "socket:/tmp/owner.sock",
    };
    const fake = createFakeStore([preferredOwnerHost]);
    await upsertDesktopDaemonConnection(
      fake.store,
      makeStatus({ ownerEndpoint: "/tmp/owner.sock" }),
    );
    expect(fake.upserts).toEqual([]);
  });
  it("does not add localhost when desktop bootstrap finds its server id already registered", async () => {
    const fake = createFakeStore([makeRelayOnlyHost("srv_desktop")]);

    const result = await upsertDesktopDaemonConnection(fake.store, makeStatus());

    expect(result).toEqual({ ok: true });
    expect(fake.upserts).toEqual([]);
  });

  it("keeps an already registered host without waiting for a listen address", async () => {
    const fake = createFakeStore([makeRelayOnlyHost("srv_desktop")]);

    const result = await upsertDesktopDaemonConnection(fake.store, makeStatus({ listen: null }));

    expect(result).toEqual({ ok: true });
    expect(fake.upserts).toEqual([]);
  });

  it("rejects a missing listen address without upserting", async () => {
    const fake = createFakeStore();

    const result = await upsertDesktopDaemonConnection(fake.store, makeStatus({ listen: null }));

    expect(result).toEqual({
      ok: false,
      error: "Desktop daemon did not return a listen address.",
    });
    expect(fake.upserts).toEqual([]);
  });

  it("rejects a missing server id without upserting", async () => {
    const fake = createFakeStore();

    const result = await upsertDesktopDaemonConnection(fake.store, makeStatus({ serverId: "" }));

    expect(result).toEqual({
      ok: false,
      error: "Desktop daemon did not return a server id.",
    });
    expect(fake.upserts).toEqual([]);
  });

  it("rejects an unsupported listen address without upserting", async () => {
    const fake = createFakeStore();

    const result = await upsertDesktopDaemonConnection(fake.store, makeStatus({ listen: "???" }));

    expect(result.ok).toBe(false);
    expect(result.ok ? "" : result.error).toContain("unsupported listen address");
    expect(fake.upserts).toEqual([]);
  });
});
