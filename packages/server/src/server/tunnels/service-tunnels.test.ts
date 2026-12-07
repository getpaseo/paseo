import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TunnelTarget } from "@getpaseo/plugin/server";
import { TunnelManager } from "./manager.js";
import {
  buildServiceTunnelExposureId,
  buildServiceTunnelSlug,
  openServiceTunnel,
  parseServiceTunnelExposureId,
} from "./service-tunnels.js";

function createRecordingManager(): { manager: TunnelManager; targets: TunnelTarget[] } {
  const targets: TunnelTarget[] = [];
  const manager = new TunnelManager();
  manager.registerProvider({
    id: "fake",
    pluginId: "fake-plugin",
    label: "Fake",
    status: async () => ({ status: "available" }),
    open(_exposureId, target, callbacks) {
      targets.push(target);
      queueMicrotask(() => {
        callbacks.onEvent({
          type: "ready",
          url: "https://fake.example.test",
          stability: "ephemeral",
        });
      });
      return {
        async close() {
          callbacks.onClosed();
        },
      };
    },
  });
  return { manager, targets };
}

const servers: net.Server[] = [];

function listenOn(host: string): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    servers.push(server);
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("Server has no TCP address"));
        return;
      }
      resolve(address.port);
    });
  });
}

afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
});

describe("service tunnels", () => {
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

  it.each(["127.0.0.1", "::1"])(
    "targets %s for a service that listens only there",
    async (host) => {
      const port = await listenOn(host);
      const { manager, targets } = createRecordingManager();

      const exposure = await openServiceTunnel(manager, {
        workspaceId: "wks_1",
        scriptName: "web",
        providerId: "fake",
        port,
        branchName: "feat/login",
        projectName: "paseo",
      });

      expect(exposure.id).toBe("service:wks_1:web");
      expect(targets).toEqual([
        expect.objectContaining({ host, port, label: "web", slug: "web--feat-login--paseo" }),
      ]);
    },
  );

  it("does not open a tunnel when nothing listens on the service port", async () => {
    const port = await listenOn("127.0.0.1");
    await new Promise<void>((resolve) => servers.pop()?.close(() => resolve()));
    const { manager, targets } = createRecordingManager();

    await expect(
      openServiceTunnel(manager, {
        workspaceId: "wks_1",
        scriptName: "web",
        providerId: "fake",
        port,
        branchName: null,
        projectName: "paseo",
      }),
    ).rejects.toThrow(`Service 'web' is not accepting connections on port ${port}`);
    expect(targets).toEqual([]);
    expect(manager.listExposures()).toEqual([]);
  });
});
