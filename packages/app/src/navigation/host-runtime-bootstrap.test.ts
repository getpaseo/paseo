import { describe, expect, it } from "vitest";
import {
  createHostRuntimeBootstrapController,
  resolveStartupBlocker,
  resolveStartupNavigationReady,
  resolveHostIndexRoute,
  resolveStartupRoute,
  startHostRuntimeBootstrap,
  bindHostRuntimeAppState,
  bindHostRuntimeNetworkRecovery,
} from "./host-runtime-bootstrap";
import type { DaemonStartResult, StartDaemonIfEnabledInput } from "@/runtime/daemon-start-service";

describe("startHostRuntimeBootstrap", () => {
  it("boots the host registry and starts the managed-daemon decision independently", async () => {
    const events: string[] = [];
    const shouldStartDaemon = async () => true;
    const store = {
      boot: async () => {
        events.push("boot");
      },
    };
    const receivedDecisions: Array<Promise<boolean>> = [];
    const daemonStartService = {
      startIfEnabled: async (input: StartDaemonIfEnabledInput) => {
        receivedDecisions.push(
          Promise.resolve(
            typeof input.shouldStart === "boolean" ? input.shouldStart : input.shouldStart(),
          ),
        );
        events.push("daemon-start-decision");
        return { ok: true as const };
      },
    };

    startHostRuntimeBootstrap({
      store,
      daemonStartService,
      shouldStartDaemon,
    });

    expect(events).toEqual(["boot", "daemon-start-decision"]);
    expect(await receivedDecisions[0]).toBe(true);
    expect(events).toEqual(["boot", "daemon-start-decision"]);
  });

  it("loads the registry before evaluating managed-daemon startup", async () => {
    const events: string[] = [];
    let resolveBoot!: () => void;
    const booted = new Promise<void>((resolve) => {
      resolveBoot = resolve;
    });
    const store = {
      boot: () => {
        events.push("boot");
        return booted;
      },
    };
    let startFinished!: Promise<DaemonStartResult>;
    const daemonStartService = {
      startIfEnabled: (input: StartDaemonIfEnabledInput) => {
        events.push("daemon-start-service");
        startFinished = (async () => {
          const shouldStart =
            typeof input.shouldStart === "boolean" ? input.shouldStart : await input.shouldStart();
          events.push(`decision:${shouldStart}`);
          return { ok: true as const };
        })();
        return startFinished;
      },
    };

    startHostRuntimeBootstrap({
      store,
      daemonStartService,
      shouldStartDaemon: () => {
        events.push("evaluate-daemon-setting");
        return true;
      },
    });

    await Promise.resolve();
    expect(events).toEqual(["boot", "daemon-start-service"]);

    resolveBoot();
    await startFinished;
    expect(events).toEqual([
      "boot",
      "daemon-start-service",
      "evaluate-daemon-setting",
      "decision:true",
    ]);
  });

  it("settles once the registry boot and the managed-daemon start have both finished", async () => {
    let resolveBoot!: () => void;
    let resolveDaemonStart!: (result: DaemonStartResult) => void;
    let settled = false;

    const bootstrap = startHostRuntimeBootstrap({
      store: {
        boot: () =>
          new Promise<void>((resolve) => {
            resolveBoot = resolve;
          }),
      },
      daemonStartService: {
        startIfEnabled: () =>
          new Promise<DaemonStartResult>((resolve) => {
            resolveDaemonStart = resolve;
          }),
      },
      shouldStartDaemon: false,
    });
    void bootstrap.then(() => {
      settled = true;
      return;
    });

    resolveBoot();
    await Promise.resolve();
    await Promise.resolve();
    expect(settled).toBe(false);

    resolveDaemonStart({ ok: false, error: "daemon failed to start" });
    await bootstrap;
    expect(settled).toBe(true);
  });
});

describe("startup blocking policy", () => {
  const noBlockerInput = {
    isDesktopRuntime: false,
    anyOnlineHostServerId: null,
    daemonStartIsRunning: false,
    daemonStartError: null,
  };

  it("does not block navigation when no startup blocker is active", () => {
    const blocker = resolveStartupBlocker(noBlockerInput);

    expect(blocker).toEqual({ kind: "none" });
    expect(resolveStartupNavigationReady({ startupBlocker: blocker })).toBe(true);
  });

  it("blocks navigation while desktop is starting the managed daemon", () => {
    const blocker = resolveStartupBlocker({
      ...noBlockerInput,
      isDesktopRuntime: true,
      daemonStartIsRunning: true,
    });

    expect(blocker).toEqual({ kind: "managed-daemon-starting" });
    expect(resolveStartupNavigationReady({ startupBlocker: blocker })).toBe(false);
  });

  it("unblocks navigation when any host is online", () => {
    const blocker = resolveStartupBlocker({
      ...noBlockerInput,
      isDesktopRuntime: true,
      anyOnlineHostServerId: "srv_desktop",
      daemonStartIsRunning: true,
    });

    expect(blocker).toEqual({ kind: "none" });
    expect(resolveStartupNavigationReady({ startupBlocker: blocker })).toBe(true);
  });

  it("keeps desktop daemon startup errors on the startup error surface", () => {
    const blocker = resolveStartupBlocker({
      ...noBlockerInput,
      isDesktopRuntime: true,
      daemonStartError: "daemon failed to start",
    });

    expect(blocker).toEqual({
      kind: "managed-daemon-error",
      message: "daemon failed to start",
    });
    expect(resolveStartupNavigationReady({ startupBlocker: blocker })).toBe(true);
  });
});

describe("resolveStartupRoute", () => {
  const baseIndexInput = {
    route: { kind: "index" as const, pathname: "/" },
    startupBlocker: { kind: "none" as const },
    hostRegistryStatus: "ready" as const,
    hosts: [],
    anyOnlineHostServerId: null,
    workspaceSelection: null,
    workspaceSelectionStatus: "unknown" as const,
    isWorkspaceSelectionLoaded: true,
    isWaitingForHost: true,
    isWaitingForSetup: false,
  };
  const baseHostInput = {
    route: { kind: "host" as const, serverId: "server-saved" },
    startupBlocker: { kind: "none" as const },
    hostRegistryStatus: "ready" as const,
    hosts: [],
  };

  it("renders non-index routes instead of making an index startup decision", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        route: { kind: "index", pathname: "/settings" },
      }),
    ).toEqual({ kind: "render" });
  });

  it("keeps startup on the splash while the persisted workspace selection is loading", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        anyOnlineHostServerId: "server-1",
        isWorkspaceSelectionLoaded: false,
      }),
    ).toEqual({ kind: "splash" });
  });

  it("keeps startup on the splash while the host registry is loading", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hostRegistryStatus: "loading",
      }),
    ).toEqual({ kind: "splash" });
  });

  it("does not treat loading hosts as an empty registry when a workspace is already restored", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hostRegistryStatus: "loading",
        workspaceSelection: { serverId: "server-1", workspaceId: "workspace-a" },
        isWaitingForHost: false,
      }),
    ).toEqual({ kind: "splash" });
  });

  it("enters the host boundary for saved workspace restore after the host registry proves the host exists", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hosts: [{ serverId: "server-1" }],
        workspaceSelection: { serverId: "server-1", workspaceId: "workspace-a" },
        workspaceSelectionStatus: "exists",
      }),
    ).toEqual({ kind: "redirect", href: "/h/server-1" });
  });

  it("restores the last workspace host even when a different host is already online", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hosts: [{ serverId: "server-offline" }, { serverId: "server-online" }],
        anyOnlineHostServerId: "server-online",
        workspaceSelection: { serverId: "server-offline", workspaceId: "workspace-a" },
        workspaceSelectionStatus: "unknown",
      }),
    ).toEqual({ kind: "redirect", href: "/h/server-offline" });
  });

  it("opens new workspace directly after workspace hydration proves the saved workspace is missing", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hosts: [{ serverId: "server-1" }],
        workspaceSelection: { serverId: "server-1", workspaceId: "workspace-a" },
        workspaceSelectionStatus: "missing",
      }),
    ).toEqual({ kind: "redirect", href: "/new?serverId=server-1" });
  });

  it("opens new workspace directly for a saved host when the restored workspace host is no longer saved", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        workspaceSelection: { serverId: "server-saved", workspaceId: "workspace-a" },
        hosts: [{ serverId: "server-next" }],
        isWaitingForHost: false,
      }),
    ).toEqual({ kind: "redirect", href: "/new?serverId=server-next" });
  });

  it("redirects directly to new workspace for the online host when no saved workspace is selected", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        anyOnlineHostServerId: "srv-desktop",
      }),
    ).toEqual({ kind: "redirect", href: "/new?serverId=srv-desktop" });
  });

  it("holds the splash over the empty home while setup may still open", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hosts: [{ serverId: "srv-desktop" }],
        anyOnlineHostServerId: "srv-desktop",
        isWaitingForSetup: true,
      }),
    ).toEqual({ kind: "splash" });
  });

  it("restores a saved workspace without waiting for setup", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hosts: [{ serverId: "server-1" }],
        workspaceSelection: { serverId: "server-1", workspaceId: "workspace-a" },
        isWaitingForSetup: true,
      }),
    ).toEqual({ kind: "redirect", href: "/h/server-1" });
  });

  it("keeps a known connecting host in app-owned routing directly on new workspace instead of showing welcome", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        hosts: [{ serverId: "server-saved" }],
        isWaitingForHost: false,
      }),
    ).toEqual({ kind: "redirect", href: "/new?serverId=server-saved" });
  });

  it("holds the splash while a startup host source can still add a host", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        isWaitingForHost: true,
      }),
    ).toEqual({ kind: "splash" });
  });

  it("shows welcome as soon as no host exists and none can still arrive", () => {
    expect(
      resolveStartupRoute({
        ...baseIndexInput,
        isWaitingForHost: false,
      }),
    ).toEqual({ kind: "redirect", href: "/welcome" });
  });

  it("keeps host routes mounted while the host registry is loading", () => {
    expect(
      resolveStartupRoute({
        ...baseHostInput,
        hostRegistryStatus: "loading",
      }),
    ).toEqual({ kind: "render" });
  });

  it("keeps host routes mounted while the managed daemon is starting", () => {
    expect(
      resolveStartupRoute({
        ...baseHostInput,
        startupBlocker: { kind: "managed-daemon-starting" },
      }),
    ).toEqual({ kind: "render" });
  });

  it("renders a host route once the route host is known", () => {
    expect(
      resolveStartupRoute({
        ...baseHostInput,
        hosts: [{ serverId: "server-saved" }],
      }),
    ).toEqual({ kind: "render" });
  });

  it("sends removed host routes to the new workspace screen for a saved host instead of welcome", () => {
    expect(
      resolveStartupRoute({
        ...baseHostInput,
        route: { kind: "host", serverId: "server-removed" },
        hosts: [{ serverId: "server-next" }],
      }),
    ).toEqual({ kind: "redirect", href: "/new?serverId=server-next" });
  });

  it("shows welcome from a host route only after the registry proves no hosts exist", () => {
    expect(
      resolveStartupRoute({
        ...baseHostInput,
        route: { kind: "host", serverId: "server-removed" },
      }),
    ).toEqual({ kind: "redirect", href: "/welcome" });
  });
});

describe("resolveHostIndexRoute", () => {
  it("restores the remembered workspace when the host index opens for the same host", () => {
    expect(
      resolveHostIndexRoute({
        serverId: "server-saved",
        workspaceSelection: { serverId: "server-saved", workspaceId: "workspace-a" },
        workspaceSelectionStatus: "exists",
      }),
    ).toEqual("/h/server-saved/workspace/workspace-a");
  });

  it("keeps restoring a remembered workspace before the host workspace list hydrates", () => {
    expect(
      resolveHostIndexRoute({
        serverId: "server-saved",
        workspaceSelection: { serverId: "server-saved", workspaceId: "workspace-a" },
        workspaceSelectionStatus: "unknown",
      }),
    ).toEqual("/h/server-saved/workspace/workspace-a");
  });

  it("opens new workspace for the host when the remembered workspace is proven missing", () => {
    expect(
      resolveHostIndexRoute({
        serverId: "server-saved",
        workspaceSelection: { serverId: "server-saved", workspaceId: "workspace-a" },
        workspaceSelectionStatus: "missing",
      }),
    ).toEqual("/new?serverId=server-saved");
  });

  it("opens new workspace for the host when the remembered workspace belongs to another host", () => {
    expect(
      resolveHostIndexRoute({
        serverId: "server-saved",
        workspaceSelection: { serverId: "server-other", workspaceId: "workspace-a" },
        workspaceSelectionStatus: "exists",
      }),
    ).toEqual("/new?serverId=server-saved");
  });

  it("opens new workspace for the host when no workspace is remembered", () => {
    expect(
      resolveHostIndexRoute({
        serverId: "server-saved",
        workspaceSelection: null,
        workspaceSelectionStatus: "unknown",
      }),
    ).toEqual("/new?serverId=server-saved");
  });
});

describe("createHostRuntimeBootstrapController", () => {
  it("starts once idempotently and exposes settled waiting state immediately to late subscribers", async () => {
    let starts = 0;
    const deferred = Promise.withResolvers<void>();
    const controller = createHostRuntimeBootstrapController(() => {
      starts += 1;
      return deferred.promise;
    });

    expect(controller.isWaitingForHost()).toBe(true);
    const notifications: boolean[] = [];
    const unsubscribe = controller.subscribe(() => {
      notifications.push(controller.isWaitingForHost());
    });

    const first = controller.start();
    const second = controller.start();
    expect(starts).toBe(1);
    expect(second).toBe(first);
    expect(controller.isWaitingForHost()).toBe(true);

    deferred.resolve();
    await first;

    expect(controller.isWaitingForHost()).toBe(false);
    expect(notifications).toEqual([false]);
    unsubscribe();

    // A provider mounting after preload settled sees isWaitingForHost() === false synchronously.
    expect(controller.isWaitingForHost()).toBe(false);
  });
});

describe("host runtime app lifecycle", () => {
  it.each(["inactive", "background"] as const)(
    "applies initial visibility and forwards lifecycle changes when mounted %s",
    (currentState) => {
      const visibility: boolean[] = [];
      let listener: ((state: "active" | "inactive" | "background") => void) | undefined;
      let subscribed = true;
      const dispose = bindHostRuntimeAppState(
        { setAppVisible: (visible) => visibility.push(visible) },
        {
          currentState,
          addEventListener: (_event, handler) => {
            listener = handler;
            return {
              remove: () => {
                subscribed = false;
              },
            };
          },
        },
      );
      expect(visibility).toEqual([false]);
      listener?.("active");
      listener?.("inactive");
      listener?.("background");
      listener?.("active");
      expect(visibility).toEqual([false, true, false, false, true]);
      dispose();
      expect(subscribed).toBe(false);
    },
  );

  it("verifies connected hosts and kicks unconnected probes on network recovery", () => {
    const calls: string[] = [];
    let emitRecovery: (() => void) | undefined;
    let subscribed = true;
    const dispose = bindHostRuntimeNetworkRecovery(
      {
        ensureConnectedAll: (options) => {
          calls.push(`ensure:${Boolean(options?.verify)}`);
        },
        kickProbeForUnconnectedWithoutClearingRefusals: async () => {
          calls.push("kick");
        },
      },
      (onRecovery) => {
        emitRecovery = onRecovery;
        return () => {
          subscribed = false;
        };
      },
    );

    expect(calls).toEqual([]);
    emitRecovery?.();
    expect(calls).toEqual(["ensure:true", "kick"]);

    dispose();
    expect(subscribed).toBe(false);
  });
});
