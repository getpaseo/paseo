import net from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import type { TunnelTarget } from "@getpaseo/plugin/server";
import { TunnelManager } from "./manager.js";
import {
  listenOnIpv6LoopbackOnly,
  type LoopbackListener,
} from "../test-utils/loopback-listener.js";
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

const closeListeners = new Set<() => Promise<void>>();

async function listenOn(host: "127.0.0.1" | "::1"): Promise<LoopbackListener> {
  if (host === "::1") {
    const listener = await listenOnIpv6LoopbackOnly();
    const close = async () => {
      closeListeners.delete(close);
      await listener.close();
    };
    closeListeners.add(close);
    return { port: listener.port, close };
  }
  return new Promise((resolve, reject) => {
    const server = net.createServer((socket) => socket.destroy());
    server.once("error", reject);
    server.listen(0, host, () => {
      const close = () => {
        closeListeners.delete(close);
        if (!server.listening) {
          return Promise.resolve();
        }
        return new Promise<void>((done) => server.close(() => done()));
      };
      closeListeners.add(close);
      const address = server.address();
      if (address === null || typeof address === "string") {
        void close();
        reject(new Error("Server has no TCP address"));
        return;
      }
      resolve({ port: address.port, close });
    });
  });
}

afterEach(async () => {
  await Promise.all(Array.from(closeListeners, (close) => close()));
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

  it.each(["127.0.0.1", "::1"] as const)(
    "targets %s for a service that listens only there",
    async (host) => {
      const { port } = await listenOn(host);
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
    const listener = await listenOn("127.0.0.1");
    await listener.close();
    const { manager, targets } = createRecordingManager();

    await expect(
      openServiceTunnel(manager, {
        workspaceId: "wks_1",
        scriptName: "web",
        providerId: "fake",
        port: listener.port,
        branchName: null,
        projectName: "paseo",
      }),
    ).rejects.toThrow(`Service 'web' is not accepting connections on port ${listener.port}`);
    expect(targets).toEqual([]);
    expect(manager.listExposures()).toEqual([]);
  });
});
