import { describe, expect, it } from "vitest";
import {
  buildServiceTunnelExposureId,
  buildServiceTunnelSlug,
  parseServiceTunnelExposureId,
  ServerInfoStatusPayloadSchema,
  SessionInboundMessageSchema,
  SessionOutboundMessageSchema,
  WorkspaceScriptPayloadSchema,
} from "./messages.js";

describe("tunnel protocol schemas", () => {
  it("accepts tunnel inbound requests and outbound responses/events", () => {
    const providerListReq = SessionInboundMessageSchema.parse({
      type: "tunnel.providers.list.request",
      requestId: "req-1",
    });
    expect(providerListReq.type).toBe("tunnel.providers.list.request");

    const openReq = SessionInboundMessageSchema.parse({
      type: "tunnel.exposure.open.request",
      requestId: "req-2",
      providerId: "cloudflared",
      host: "127.0.0.1",
      port: 4321,
      label: "External MCP",
      slug: "mcp",
    });
    expect(openReq.type).toBe("tunnel.exposure.open.request");

    const closeReq = SessionInboundMessageSchema.parse({
      type: "tunnel.exposure.close.request",
      requestId: "req-3",
      exposureId: "tun_1",
    });
    expect(closeReq.type).toBe("tunnel.exposure.close.request");

    const exposure = {
      id: "tun_1",
      providerId: "cloudflared",
      target: { host: "127.0.0.1", port: 4321, label: "External MCP", slug: "mcp" },
      state: "ready" as const,
      url: "https://demo.trycloudflare.com",
      stability: "ephemeral" as const,
      detail: null,
      error: null,
      createdAt: "2026-11-27T10:00:00.000Z",
      updatedAt: "2026-11-27T10:00:01.000Z",
    };

    const listRes = SessionOutboundMessageSchema.parse({
      type: "tunnel.exposures.list.response",
      payload: {
        requestId: "req-4",
        exposures: [exposure],
        subscriptionId: "sub-1",
      },
    });
    expect(listRes.type).toBe("tunnel.exposures.list.response");

    const changed = SessionOutboundMessageSchema.parse({
      type: "tunnel.exposure.changed",
      payload: {
        subscriptionId: "sub-1",
        exposure,
      },
    });
    expect(changed.type).toBe("tunnel.exposure.changed");

    const providersRes = SessionOutboundMessageSchema.parse({
      type: "tunnel.providers.list.response",
      payload: {
        requestId: "req-1",
        providers: [
          {
            id: "cloudflared",
            pluginId: "cloudflared-tunnel",
            label: "Cloudflare Tunnel",
            availability: { status: "available", detail: "cloudflared 2026.1.0" },
          },
          {
            id: "tailscale-funnel",
            pluginId: "tailscale-funnel",
            label: "Tailscale Funnel",
            availability: {
              status: "unavailable",
              reason: "tailscale CLI is not installed",
              installUrl: "https://tailscale.com/download",
            },
          },
        ],
      },
    });
    expect(providersRes.type).toBe("tunnel.providers.list.response");
  });

  it("exposes optional server_info.features.tunnelProviders while remaining backward compatible", () => {
    const base = {
      status: "server_info" as const,
      serverId: "srv_1",
      hostname: "devbox",
      version: "0.17.6",
    };
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...base, features: { tunnelProviders: true } }).features
        ?.tunnelProviders,
    ).toBe(true);
    expect(
      ServerInfoStatusPayloadSchema.parse({ ...base, features: {} }).features?.tunnelProviders,
    ).toBeUndefined();
  });

  it("parses WorkspaceScriptPayload with optional tunnel state and remains wire-compatible", () => {
    const legacy = WorkspaceScriptPayloadSchema.parse({
      scriptName: "web",
      hostname: "web",
      port: 3000,
      lifecycle: "running",
      health: "healthy",
    });
    expect(legacy.tunnel).toBeUndefined();

    const withTunnel = WorkspaceScriptPayloadSchema.parse({
      scriptName: "web",
      type: "service",
      hostname: "web",
      port: 3000,
      localProxyUrl: null,
      publicProxyUrl: "https://demo.trycloudflare.com",
      proxyUrl: "https://demo.trycloudflare.com",
      tunnel: {
        exposureId: "service:wks_1:web",
        providerId: "cloudflared",
        state: "ready",
        url: "https://demo.trycloudflare.com",
        stability: "ephemeral",
        detail: null,
        error: null,
      },
      lifecycle: "running",
      health: "healthy",
      exitCode: null,
      terminalId: "term-1",
    });
    expect(withTunnel.tunnel).toEqual({
      exposureId: "service:wks_1:web",
      providerId: "cloudflared",
      state: "ready",
      url: "https://demo.trycloudflare.com",
      stability: "ephemeral",
      detail: null,
      error: null,
    });

    const withNullTunnel = WorkspaceScriptPayloadSchema.parse({
      scriptName: "web",
      hostname: "web",
      port: 3000,
      tunnel: null,
      lifecycle: "running",
      health: null,
    });
    expect(withNullTunnel.tunnel).toBeNull();
  });

  it("builds and parses service tunnel exposure IDs and clean slugs", () => {
    const id = buildServiceTunnelExposureId("wks_abc", "dev:web");
    expect(id).toBe("service:wks_abc:dev:web");
    expect(parseServiceTunnelExposureId(id)).toEqual({
      workspaceId: "wks_abc",
      scriptName: "dev:web",
    });
    expect(parseServiceTunnelExposureId("tun_123")).toBeNull();
    expect(parseServiceTunnelExposureId("service:missing-script")).toBeNull();
    expect(parseServiceTunnelExposureId("service::web")).toBeNull();
    expect(parseServiceTunnelExposureId("service:wks_1:")).toBeNull();

    expect(
      buildServiceTunnelSlug({
        scriptName: "dev",
        branchName: "feat/login",
        projectName: "My App",
      }),
    ).toBe("dev--feat-login--my-app");
    expect(
      buildServiceTunnelSlug({
        scriptName: "dev",
        branchName: "main",
        projectName: "paseo",
      }),
    ).toBe("dev--paseo");
    expect(
      buildServiceTunnelSlug({
        scriptName: "dev",
        branchName: null,
        projectName: "paseo",
      }),
    ).toBe("dev--paseo");

    const longSlug = buildServiceTunnelSlug({
      scriptName: "very-long-service-name",
      branchName: "feature/really-really-long-branch-name-for-testing",
      projectName: "organization-monorepo-application",
    });
    expect(longSlug.length).toBeLessThanOrEqual(63);
    expect(longSlug).toMatch(/^[a-z0-9-]+--[0-9a-f]{8}$/);
  });
});
