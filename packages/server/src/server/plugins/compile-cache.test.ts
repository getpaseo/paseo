import { mkdtemp, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import pino from "pino";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginCompileCache } from "./compile-cache.js";
import { compileDirectoryPlugin } from "./compiler.js";
import { PluginRuntime } from "./runtime.js";

const roots: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

afterEach(async () => {
  while (roots.length > 0) {
    const root = roots.pop();
    if (root) await rm(root, { recursive: true, force: true });
  }
});

describe("PluginCompileCache", () => {
  it("persists compiled bundles, invalidates on input/manifest/config/entry changes, and revalidates compatibility", async () => {
    const root = await makeTempDir("paseo-plugin-cache-");
    const pluginDir = path.join(root, "plugin");
    const cacheDir = path.join(root, "cache");
    await mkdir(pluginDir, { recursive: true });
    await mkdir(path.join(pluginDir, "shared"), { recursive: true });
    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "cached-plugin", requirements: { paseo: ">=0.20.0" } }),
    );
    await writeFile(path.join(pluginDir, "shared", "helper.ts"), 'export const LABEL = "v1";\n');
    await writeFile(
      path.join(pluginDir, "index.client.ts"),
      'import { LABEL } from "./shared/helper"; export default function contribute() { return LABEL; }\n',
    );
    await writeFile(
      path.join(pluginDir, "index.server.ts"),
      'import { LABEL } from "./shared/helper"; export default function contribute() { return () => LABEL; }\n',
    );

    const cache = new PluginCompileCache(cacheDir);
    const compiled = await compileDirectoryPlugin(pluginDir, "0.20.3");
    await cache.write(pluginDir, undefined, compiled);

    const cached = await cache.read(pluginDir, "0.20.3");
    expect(cached).toEqual({
      manifest: compiled.manifest,
      clientBundle: compiled.clientBundle,
      serverBundle: compiled.serverBundle,
    });
    expect(await cache.read(pluginDir, "0.20.3", "other-builtin")).toBeNull();

    // Compatibility is still enforced on cache hits.
    await expect(cache.read(pluginDir, "0.19.0")).rejects.toThrow("requires Paseo");

    // Editing a transitive source input invalidates the cache.
    await writeFile(path.join(pluginDir, "shared", "helper.ts"), 'export const LABEL = "v2";\n');
    expect(await cache.read(pluginDir, "0.20.3")).toBeNull();

    const recompiledAfterSource = await compileDirectoryPlugin(pluginDir, "0.20.3");
    await cache.write(pluginDir, undefined, recompiledAfterSource);
    expect(await cache.read(pluginDir, "0.20.3")).not.toBeNull();

    // Editing manifest or adding tsconfig.json invalidates the cache.
    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "cached-plugin", name: "Renamed", requirements: { paseo: ">=0.20.0" } }),
    );
    expect(await cache.read(pluginDir, "0.20.3")).toBeNull();

    const recompiledAfterManifest = await compileDirectoryPlugin(pluginDir, "0.20.3");
    await cache.write(pluginDir, undefined, recompiledAfterManifest);
    await writeFile(path.join(pluginDir, "tsconfig.json"), '{"compilerOptions":{"strict":true}}\n');
    expect(await cache.read(pluginDir, "0.20.3")).toBeNull();

    // Switching resolved entry path invalidates the cache.
    const recompiledAfterTsconfig = await compileDirectoryPlugin(pluginDir, "0.20.3");
    await cache.write(pluginDir, undefined, recompiledAfterTsconfig);
    await rm(path.join(pluginDir, "index.client.ts"));
    expect(await cache.read(pluginDir, "0.20.3")).toBeNull();

    if (process.platform !== "win32") {
      const dirInfo = await stat(cacheDir);
      expect(dirInfo.mode & 0o777).toBe(0o700);
    }
  }, 20_000);

  it("reuses persisted compiled bundles across PluginRuntime restarts without recompiling", async () => {
    const root = await makeTempDir("paseo-plugin-runtime-cache-");
    const pluginDir = path.join(root, "builtin-cached");
    const cacheDir = path.join(root, "cache");
    await mkdir(pluginDir, { recursive: true });
    await writeFile(
      path.join(pluginDir, "paseo-plugin.json"),
      JSON.stringify({ id: "builtin-cached", requirements: { paseo: ">=0.20.0" } }),
    );
    await writeFile(
      path.join(pluginDir, "index.server.ts"),
      "export default function contribute() { return () => {}; }\n",
    );

    const compileSpy = vi.fn(compileDirectoryPlugin);
    const sessionHost: ConstructorParameters<typeof PluginRuntime>[2]["sessionHost"] = {
      sendPluginNotification: () => ({ status: "delivered" }),
      async attachPluginSocket(_pluginId, socket) {
        const closed = new Promise<void>((resolve) => socket.once("close", resolve));
        socket.on("message", (data) => {
          if (typeof data !== "string") return;
          const message = JSON.parse(data);
          if (message.type !== "hello") return;
          socket.send(
            JSON.stringify({
              type: "session",
              message: {
                type: "status",
                payload: {
                  status: "server_info",
                  serverId: "plugin-cache-test",
                  hostname: "plugin-cache-test",
                  version: "0.20.3",
                  features: {},
                },
              },
            }),
          );
        });
        return { closed };
      },
    };
    const runtime1 = new PluginRuntime(pino({ level: "silent" }), "0.20.3", {
      compileCacheDirectory: cacheDir,
      compileDirectory: compileSpy,
      sessionHost,
    });
    const runtime2 = new PluginRuntime(pino({ level: "silent" }), "0.20.3", {
      compileCacheDirectory: cacheDir,
      compileDirectory: compileSpy,
      sessionHost,
    });

    try {
      await runtime1.startBuiltinPlugin({ id: "builtin-cached", directory: pluginDir });
      expect(compileSpy).toHaveBeenCalledTimes(1);
      await runtime1.stopAll();

      await runtime2.startBuiltinPlugin({ id: "builtin-cached", directory: pluginDir });
      expect(compileSpy).toHaveBeenCalledTimes(1);
      expect(runtime2.catalog().map((entry) => entry.id)).toEqual(["builtin-cached"]);
    } finally {
      await runtime1.stopAll();
      await runtime2.stopAll();
    }
  }, 20_000);
});
