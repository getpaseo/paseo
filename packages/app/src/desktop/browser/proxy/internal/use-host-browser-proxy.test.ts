import { describe, expect, it } from "vitest";
import { resolveBrowserProxyPaneState } from "./use-host-browser-proxy";

const noop = () => {};

describe("resolveBrowserProxyPaneState", () => {
  it("fails closed while connecting or offline before a host partition has been prepared", () => {
    expect(
      resolveBrowserProxyPaneState({
        routing: { kind: "remote", support: "host_connecting" },
        effectiveRoutingMode: "host",
        profileSlug: "default",
        hostLabel: "devbox",
        proxyStatusSnapshot: null,
        ensureError: null,
        onRetry: noop,
      }),
    ).toEqual({
      kind: "connecting",
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel: "devbox",
      isReconnecting: false,
    });

    expect(
      resolveBrowserProxyPaneState({
        routing: { kind: "remote", support: "host_offline" },
        effectiveRoutingMode: "host",
        profileSlug: "default",
        hostLabel: "devbox",
        proxyStatusSnapshot: {
          serverId: "srv-remote",
          profilePartitions: { default: "persist:paseo-browser-host-0123456789abcdef" },
          status: "connecting",
          error: null,
          socksPort: null,
        },
        ensureError: null,
        onRetry: noop,
      }),
    ).toEqual({
      kind: "host_offline",
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel: "devbox",
    });
  });

  it("keeps the prepared host partition mounted across transient host disconnects and reconnects", () => {
    const preparedSnapshot = {
      serverId: "srv-remote",
      profilePartitions: { default: "persist:paseo-browser-host-0123456789abcdef" },
      status: "ready" as const,
      error: null,
      socksPort: 41234,
    };

    expect(
      resolveBrowserProxyPaneState({
        routing: { kind: "remote", support: "host_offline" },
        effectiveRoutingMode: "host",
        profileSlug: "default",
        hostLabel: "devbox",
        proxyStatusSnapshot: preparedSnapshot,
        ensureError: null,
        onRetry: noop,
      }),
    ).toEqual({
      kind: "ready",
      partition: preparedSnapshot.profilePartitions.default,
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel: "devbox",
      proxyStatus: "reconnecting",
    });

    expect(
      resolveBrowserProxyPaneState({
        routing: { kind: "remote", support: "host_connecting" },
        effectiveRoutingMode: "host",
        profileSlug: "default",
        hostLabel: "devbox",
        proxyStatusSnapshot: preparedSnapshot,
        ensureError: null,
        onRetry: noop,
      }),
    ).toEqual({
      kind: "ready",
      partition: preparedSnapshot.profilePartitions.default,
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel: "devbox",
      proxyStatus: "reconnecting",
    });
  });

  it("keeps the prepared host partition mounted when a background poll left cached status in error as host returns online", () => {
    const supportedRouting = {
      kind: "remote" as const,
      support: "supported" as const,
      target: "tcp://10.0.0.5:6767",
    };

    expect(
      resolveBrowserProxyPaneState({
        routing: supportedRouting,
        effectiveRoutingMode: "host",
        profileSlug: "default",
        hostLabel: "devbox",
        proxyStatusSnapshot: {
          serverId: "srv-remote",
          profilePartitions: { default: "persist:paseo-browser-host-0123456789abcdef" },
          status: "error",
          error: "Host disconnected",
          socksPort: 41234,
        },
        ensureError: null,
        onRetry: noop,
      }),
    ).toEqual({
      kind: "ready",
      partition: "persist:paseo-browser-host-0123456789abcdef",
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel: "devbox",
      proxyStatus: "error",
    });

    // Once the live snapshot recovers to ready, a stale hook-local ensureError
    // must not pin the prepared pill dot to error.
    expect(
      resolveBrowserProxyPaneState({
        routing: supportedRouting,
        effectiveRoutingMode: "host",
        profileSlug: "default",
        hostLabel: "devbox",
        proxyStatusSnapshot: {
          serverId: "srv-remote",
          profilePartitions: { default: "persist:paseo-browser-host-0123456789abcdef" },
          status: "ready",
          error: null,
          socksPort: 41234,
        },
        ensureError: "Unable to create ticket",
        onRetry: noop,
      }),
    ).toEqual({
      kind: "ready",
      partition: "persist:paseo-browser-host-0123456789abcdef",
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel: "devbox",
      proxyStatus: "ready",
    });

    // Unprepared partition (socksPort === null) still fails closed with proxy_error.
    expect(
      resolveBrowserProxyPaneState({
        routing: supportedRouting,
        effectiveRoutingMode: "host",
        profileSlug: "default",
        hostLabel: "devbox",
        proxyStatusSnapshot: {
          serverId: "srv-remote",
          profilePartitions: { default: "persist:paseo-browser-host-0123456789abcdef" },
          status: "error",
          error: "Unable to create ticket",
          socksPort: null,
        },
        ensureError: null,
        onRetry: noop,
      }),
    ).toEqual({
      kind: "proxy_error",
      isRemoteHost: true,
      effectiveRoutingMode: "host",
      hostLabel: "devbox",
      message: "Unable to create ticket",
      retry: noop,
    });
  });

  describe("routed hosts", () => {
    const routedTarget = { via: "unix:///tmp/paseo.sock", serverId: "srv-dev" };
    const input = {
      effectiveRoutingMode: "host" as const,
      profileSlug: "default",
      hostLabel: "dev",
      ensureError: null,
      onRetry: noop,
    };

    it("connects through the origin, then mounts the routed host's own partition", () => {
      const routing = {
        kind: "remote" as const,
        support: "supported" as const,
        target: routedTarget,
      };
      expect(
        resolveBrowserProxyPaneState({ ...input, routing, proxyStatusSnapshot: null }),
      ).toEqual({
        kind: "connecting",
        isRemoteHost: true,
        effectiveRoutingMode: "host",
        hostLabel: "dev",
        isReconnecting: false,
      });
      expect(
        resolveBrowserProxyPaneState({
          ...input,
          routing,
          proxyStatusSnapshot: {
            serverId: "srv-dev",
            profilePartitions: { default: "persist:paseo-browser-host-dev" },
            status: "ready",
            error: null,
            socksPort: 41000,
          },
        }),
      ).toEqual({
        kind: "ready",
        partition: "persist:paseo-browser-host-dev",
        isRemoteHost: true,
        effectiveRoutingMode: "host",
        hostLabel: "dev",
        proxyStatus: "ready",
      });
    });

    it("shows the update prompt when the origin or routed daemon lacks routed tunnels", () => {
      expect(
        resolveBrowserProxyPaneState({
          ...input,
          routing: { kind: "remote", support: "daemon_update_required" },
          proxyStatusSnapshot: null,
        }),
      ).toEqual({
        kind: "daemon_update_required",
        isRemoteHost: true,
        effectiveRoutingMode: "host",
        hostLabel: "dev",
      });
    });

    it("keeps a prepared routed partition mounted while its origin reconnects", () => {
      expect(
        resolveBrowserProxyPaneState({
          ...input,
          routing: { kind: "remote", support: "host_connecting" },
          proxyStatusSnapshot: {
            serverId: "srv-dev",
            profilePartitions: { default: "persist:paseo-browser-host-dev" },
            status: "ready",
            error: null,
            socksPort: 41000,
          },
        }),
      ).toMatchObject({ kind: "ready", proxyStatus: "reconnecting" });
    });
  });

  describe("browser profiles", () => {
    const hostDefault = "persist:paseo-browser-host-0123456789abcdef";
    const hostWork = `${hostDefault}-profile-work`;
    const supportedRouting = {
      kind: "remote" as const,
      support: "supported" as const,
      target: "tcp://10.0.0.5:6767",
    };
    const base = {
      hostLabel: "devbox",
      ensureError: null,
      onRetry: noop,
    };

    it("mounts the local partition of the tab's profile when routing locally", () => {
      expect(
        resolveBrowserProxyPaneState({
          ...base,
          routing: supportedRouting,
          effectiveRoutingMode: "local",
          profileSlug: "work",
          proxyStatusSnapshot: null,
        }),
      ).toMatchObject({ kind: "ready", partition: "persist:paseo-profile-work" });
    });

    it("waits for the host to bind the profile's session instead of mounting another profile", () => {
      expect(
        resolveBrowserProxyPaneState({
          ...base,
          routing: supportedRouting,
          effectiveRoutingMode: "host",
          profileSlug: "work",
          proxyStatusSnapshot: {
            serverId: "srv-remote",
            profilePartitions: { default: hostDefault },
            status: "ready",
            error: null,
            socksPort: 41234,
          },
        }),
      ).toMatchObject({ kind: "connecting", effectiveRoutingMode: "host" });
    });

    it("waits for a profile whose slug matches an Object property name", () => {
      expect(
        resolveBrowserProxyPaneState({
          ...base,
          routing: supportedRouting,
          effectiveRoutingMode: "host",
          profileSlug: "constructor",
          proxyStatusSnapshot: {
            serverId: "srv-remote",
            profilePartitions: { default: hostDefault },
            status: "ready",
            error: null,
            socksPort: 41234,
          },
        }),
      ).toMatchObject({ kind: "connecting", effectiveRoutingMode: "host" });
    });

    it("mounts the host partition of the tab's profile once it is bound", () => {
      const snapshot = {
        serverId: "srv-remote",
        profilePartitions: { default: hostDefault, work: hostWork },
        status: "ready" as const,
        error: null,
        socksPort: 41234,
      };
      expect(
        resolveBrowserProxyPaneState({
          ...base,
          routing: supportedRouting,
          effectiveRoutingMode: "host",
          profileSlug: "work",
          proxyStatusSnapshot: snapshot,
        }),
      ).toEqual({
        kind: "ready",
        partition: hostWork,
        isRemoteHost: true,
        effectiveRoutingMode: "host",
        hostLabel: "devbox",
        proxyStatus: "ready",
      });
      expect(
        resolveBrowserProxyPaneState({
          ...base,
          routing: { kind: "remote", support: "host_offline" },
          effectiveRoutingMode: "host",
          profileSlug: "work",
          proxyStatusSnapshot: snapshot,
        }),
      ).toMatchObject({ kind: "ready", partition: hostWork, proxyStatus: "reconnecting" });
    });
  });
});
