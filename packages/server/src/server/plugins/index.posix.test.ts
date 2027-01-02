import { execFileSync, spawn } from "node:child_process";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { createInterface } from "node:readline";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTempDir } from "../../test-utils/temp-dir.js";
import { BuiltinPluginLoader } from "./builtin/index.js";
import type { PluginService } from "./index.js";
import { createPluginTestService } from "./test-fixtures/plugin-service-harness.js";

describe.skipIf(process.platform === "win32")("PluginService POSIX-only", () => {
  // Inspects POSIX process table (`ps -axo ppid=,stat=,command=`) for zombie/lingering children.
  it("reaps compiler children after starting and reloading a client-only directory plugin", async () => {
    const directory = await createTempDir("paseo-plugin-reaping-");
    const id = "client-only-reaping";
    await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }));
    await writeFile(
      path.join(directory, "index.client.ts"),
      "export default function contribute() {}",
    );
    const service = createPluginTestService(
      directory,
      { [id]: { source: "directory", path: directory } },
      { builtinPlugins: new BuiltinPluginLoader(directory, []) },
    );
    const compilerChildren = () =>
      execFileSync("ps", ["-axo", "ppid=,stat=,command="], { encoding: "utf8" })
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => {
          const [parent, state, ...command] = line.split(/\s+/);
          return (
            parent === String(process.pid) &&
            (state?.startsWith("Z") || /esbuild|compiler-worker/.test(command.join(" ")))
          );
        });
    try {
      await service.start();
      expect(service.catalog()[0]?.id).toBe(id);
      await expect.poll(compilerChildren, { timeout: 5_000 }).toEqual([]);
      await service.reloadPlugin(id);
      expect(service.catalog()[0]?.id).toBe(id);
      await expect.poll(compilerChildren, { timeout: 5_000 }).toEqual([]);
    } finally {
      await service.stopAllPlugins();
    }
  }, 20_000);
});

async function createPlugin(id: string, source: string): Promise<string> {
  const directory = await createTempDir("paseo-plugin-service-");
  await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id }));
  await writeFile(path.join(directory, "index.server.ts"), source);
  return directory;
}

function catalogIds(service: PluginService): string[] {
  return service
    .catalog()
    .map(({ id }) => id)
    .sort();
}

// These cases require Linux, python3, and filesystem lease support; they skip on other platforms.
describe.skipIf(process.platform !== "linux")("provider icon publication races", () => {
  const pluginId = "provider-icon-race";
  const request = {
    versions: [1],
    capabilities: [],
    launch: { command: process.execPath, args: [], env: {} },
  };

  async function withBlockedIcon(
    iconOwner: "provider" | "usage",
    run: (fixture: {
      service: PluginService;
      track: <T>(promise: Promise<T>) => Promise<T>;
      release: () => void;
      enabling: ReturnType<PluginService["enablePlugin"]>;
    }) => Promise<void>,
  ) {
    const home = await createTempDir("paseo-plugin-home-");
    const directory = await createPlugin(
      pluginId,
      `import { z } from "zod";
export default function contribute(server) {
  server.registerProvider({
    id: "plugin-agent", label: "Plugin agent", ${iconOwner === "provider" ? 'icon: "icon.svg",' : ""}
    async connect() { throw new Error("connected to live plugin"); },
  });
  ${iconOwner === "usage" ? 'server.registerUsageSource({ id: "usage", label: "Usage", icon: "icon.svg", input: z.object({}), discover: async () => [], fetch: async () => ({ status: "available", windows: [] }) });' : ""}
  return () => {};
}`,
    );
    const icon = path.join(directory, "icon.svg");
    await writeFile(icon, '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>');

    // SIGIO confirms the real read is blocked; stdin releases the Linux write lease.
    const lease = spawn("python3", [
      "-u",
      "-c",
      `import fcntl, signal, sys
f = open(sys.argv[1], 'r+')
signal.signal(signal.SIGIO, lambda *_: print('blocked', flush=True))
fcntl.fcntl(f, fcntl.F_SETLEASE, fcntl.F_WRLCK)
print('leased', flush=True)
sys.stdin.readline()
fcntl.fcntl(f, fcntl.F_SETLEASE, fcntl.F_UNLCK)
`,
      icon,
    ]);
    let stderr = "";
    let released = false;
    lease.stderr.setEncoding("utf8");
    lease.stderr.on("data", (data: string) => (stderr += data));
    const failure = new Promise<never>((_resolve, reject) => {
      lease.on("error", (error) =>
        reject(new Error(`Unable to start python3 lease helper: ${error.message}`)),
      );
      lease.on("exit", (code) => {
        if (!released && code !== 0)
          reject(new Error(`python3 lease helper exited with code ${code}: ${stderr}`));
      });
    });
    void failure.catch(() => {});
    const reader = createInterface({ input: lease.stdout });
    const lines = reader[Symbol.asyncIterator]();
    const nextLine = () => Promise.race([lines.next(), failure]);
    const service = createPluginTestService(home, {
      [pluginId]: { source: "directory", path: directory, enabled: false },
    });
    const pending: Promise<unknown>[] = [];
    const track = <T>(promise: Promise<T>) => {
      pending.push(promise);
      // Handle rejection immediately while the test controls the lease.
      void promise.catch(() => {});
      return promise;
    };
    const release = () => {
      if (released) return;
      released = true;
      lease.stdin.end("release\n");
    };
    const cleanupLease = () => {
      release();
      reader.close();
      lease.kill();
    };
    onTestFinished(cleanupLease);
    try {
      expect((await nextLine()).value).toBe("leased");
      await service.start();
      const enabling = track(service.enablePlugin(pluginId));
      const earlySettlement = enabling.then(
        () => {
          throw new Error("enablePlugin settled before opening icon");
        },
        (error: unknown) => {
          throw error;
        },
      );
      void earlySettlement.catch(() => {});
      expect((await Promise.race([nextLine(), earlySettlement])).value).toBe("blocked");
      await run({ service, track, release, enabling });
    } finally {
      release();
      await Promise.allSettled(pending);
      await service.stopAllPlugins();
      cleanupLease();
    }
  }

  async function waitForDisabled(service: PluginService) {
    await vi.waitFor(
      async () => {
        expect((await service.listPlugins())[0]?.enabled).toBe(false);
        expect(catalogIds(service)).not.toContain(pluginId);
      },
      { timeout: 5_000 },
    );
  }

  async function waitForRemoved(service: PluginService) {
    await vi.waitFor(
      async () => {
        expect(await service.listPlugins()).toEqual([]);
        expect(catalogIds(service)).not.toContain(pluginId);
      },
      { timeout: 5_000 },
    );
  }

  async function waitForEnabled(service: PluginService) {
    await vi.waitFor(
      async () => {
        expect((await service.listPlugins())[0]?.enabled).toBe(true);
      },
      { timeout: 5_000 },
    );
  }

  async function expectOneLiveProvider(service: PluginService) {
    const registrations = service.getProviderRegistrations();
    expect(registrations.map(({ id }) => id)).toEqual(["plugin-agent"]);
    await expect(registrations[0]!.connect(request)).rejects.toThrow("connected to live plugin");
  }

  it("does not publish after disable interrupts a provider icon read", async () => {
    await withBlockedIcon("provider", async ({ service, track, release, enabling }) => {
      const disabling = track(service.disablePlugin(pluginId));
      await waitForDisabled(service);
      release();
      await expect(enabling).rejects.toThrow("start cancelled");
      await disabling;
      expect(service.getProviderRegistrations()).toEqual([]);
      await service.enablePlugin(pluginId);
      await expectOneLiveProvider(service);
    });
  }, 20_000);

  it("does not publish after removal interrupts a provider icon read", async () => {
    await withBlockedIcon("provider", async ({ service, track, release, enabling }) => {
      const removing = track(service.removePlugin(pluginId));
      await waitForRemoved(service);
      release();
      await expect(enabling).rejects.toThrow("start cancelled");
      await removing;
      expect(service.getProviderRegistrations()).toEqual([]);
    });
  }, 20_000);

  it("publishes one provider after disable and re-enable interrupt a provider icon read", async () => {
    await withBlockedIcon("provider", async ({ service, track, release, enabling }) => {
      const disabling = track(service.disablePlugin(pluginId));
      await waitForDisabled(service);
      const reenabling = track(service.enablePlugin(pluginId));
      await waitForEnabled(service);
      release();
      await expect(enabling).rejects.toThrow("start cancelled");
      await Promise.all([disabling, reenabling]);
      await expectOneLiveProvider(service);
      expect((await service.listPlugins())[0]).toMatchObject({
        id: pluginId,
        enabled: true,
        status: "running",
      });
      expect((await service.listPlugins())[0]?.error).toBeUndefined();
    });
  }, 20_000);

  it("does not publish after disable interrupts startup", async () => {
    await withBlockedIcon("usage", async ({ service, track, release, enabling }) => {
      const disabling = track(service.disablePlugin(pluginId));
      await waitForDisabled(service);
      release();
      await expect(enabling).rejects.toThrow("start cancelled");
      await disabling;
      expect(service.getProviderRegistrations()).toEqual([]);
      expect(await service.listUsageReports()).toEqual([]);
    });
  }, 20_000);

  it("does not publish after removal interrupts startup", async () => {
    await withBlockedIcon("usage", async ({ service, track, release, enabling }) => {
      const removing = track(service.removePlugin(pluginId));
      await waitForRemoved(service);
      release();
      await expect(enabling).rejects.toThrow("start cancelled");
      await removing;
      expect(service.getProviderRegistrations()).toEqual([]);
      expect(await service.listUsageReports()).toEqual([]);
    });
  }, 20_000);

  it("publishes one provider after disable and re-enable interrupt startup", async () => {
    await withBlockedIcon("usage", async ({ service, track, release, enabling }) => {
      const disabling = track(service.disablePlugin(pluginId));
      await waitForDisabled(service);
      const reenabling = track(service.enablePlugin(pluginId));
      await waitForEnabled(service);
      release();
      await expect(enabling).rejects.toThrow("start cancelled");
      await Promise.all([disabling, reenabling]);
      await expectOneLiveProvider(service);
    });
  }, 20_000);
});
