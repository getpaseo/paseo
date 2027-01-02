import { expect, test } from "vitest";
import { collectStaticImportGraph } from "../../../../scripts/test-support/static-import-graph.mts";

test("keeps daemon-client APIs out of the server public entry", async () => {
  const serverExports = await import("./exports.js");

  expect(serverExports.createPaseoDaemon).toBeTypeOf("function");
  expect(serverExports.resolvePaseoHome).toBeTypeOf("function");

  for (const name of [
    "DaemonClient",
    "DaemonClientConfig",
    "ConnectionState",
    "DaemonEvent",
    "WebSocketFactory",
    "WebSocketLike",
  ]) {
    expect(serverExports).not.toHaveProperty(name);
  }
});

// Keep the emitted dependency tree intact: production runs unbundled modules,
// so tree-shaking must not hide the cost of an unused re-export.
test.each([
  ["desktop daemon management", "../../../desktop/src/daemon/daemon-manager.ts"],
  ["supervisor", "../../scripts/supervisor-entrypoint.ts"],
  ["daemon control", "@getpaseo/server/daemon-control"],
  ["daemon files", "@getpaseo/server/daemon-files"],
  ["configuration without the session admission resolver", "@getpaseo/server/configuration"],
])("%s does not load the daemon runtime or wire schemas", async (_name, entry) => {
  const inputs = await runtimeDependencies(entry);
  expect(inputs.filter((file) => /\/(?:bootstrap|messages)\.[jt]s$/.test(file))).toEqual([]);
});

test("daemon-files stays zero-Zod at startup and excludes runtime internals", async () => {
  const staticGraph = await runtimeGraph("@getpaseo/server/daemon-files", {
    staticOnly: true,
  });
  expect(
    staticGraph.inputs.filter((file) => /(?:persisted-config|tree-kill|\/zod\/)/.test(file)),
  ).toEqual([]);
  expect(
    staticGraph.externals.filter(
      (specifier) =>
        specifier === "zod" || specifier.startsWith("zod/") || specifier === "tree-kill",
    ),
  ).toEqual([]);

  const runtimeInputs = await runtimeDependencies("@getpaseo/server/daemon-files");
  expect(
    runtimeInputs.filter((file) =>
      /\/(?:bootstrap|messages|terminal-worker-reaper)\.ts$/.test(file),
    ),
  ).toEqual([]);
});

test("daemon-control stays zero-Zod and excludes persisted-config and terminal-worker-reaper", async () => {
  const { inputs, externals } = await runtimeGraph("@getpaseo/server/daemon-control", {
    staticOnly: true,
  });
  expect(
    inputs.filter((file) =>
      /(?:persisted-config|terminal-worker-reaper|tree-kill|\/zod\/)/.test(file),
    ),
  ).toEqual([]);
  expect(
    externals.filter(
      (specifier) =>
        specifier === "zod" || specifier.startsWith("zod/") || specifier === "tree-kill",
    ),
  ).toEqual([]);
});

test("network subpath exposes only the stateless WebSocket proxy factory without undici", async () => {
  const networkExports = await import("./network/websocket-proxy-agent.js");
  expect(Object.keys(networkExports)).toEqual(["createWebSocketProxyAgent"]);
  expect(networkExports.createWebSocketProxyAgent).toBeTypeOf("function");

  const { inputs, externals } = await runtimeGraph("@getpaseo/server/network", {
    staticOnly: true,
  });
  expect(inputs.some((file) => /\/network\/websocket-proxy-agent\.[jt]s$/.test(file))).toBe(true);
  expect(inputs.filter((file) => /\/network\/index\.[jt]s$/.test(file))).toEqual([]);
  expect(externals).not.toContain("undici");
});

test("CLI command registration does not load the daemon implementation", async () => {
  const inputs = await runtimeDependencies("../../../cli/src/cli.ts");
  expect(
    inputs.filter((file) => /\/(?:bootstrap|agent-manager|session)\.[jt]s$/.test(file)),
  ).toEqual([]);
});

async function runtimeGraph(
  entry: string,
  options: { staticOnly?: boolean } = {},
): Promise<{ inputs: string[]; externals: string[] }> {
  const { build } = await import("esbuild");
  const { fileURLToPath } = await import("node:url");
  const { isAbsolute } = await import("node:path");
  const externals = new Set<string>();
  const result = await build({
    stdin: {
      contents: `import ${JSON.stringify(entry.startsWith("@") ? entry : fileURLToPath(new URL(entry, import.meta.url)))};`,
      resolveDir: fileURLToPath(new URL(".", import.meta.url)),
    },
    outdir: options.staticOnly ? "/tmp/paseo-exports-graph-check" : undefined,
    splitting: options.staticOnly ?? false,
    bundle: true,
    write: false,
    metafile: true,
    treeShaking: false,
    platform: "node",
    // Server unit CI builds dependency workspaces, then tests server source.
    conditions: ["source"],
    format: "esm",
    logLevel: "silent",
    plugins: [
      {
        name: "external-vendors",
        setup(builder) {
          builder.onResolve({ filter: /^[^./]/ }, ({ path }) => {
            if (!isAbsolute(path) && !path.startsWith("@getpaseo/")) {
              externals.add(path);
              return { path, external: true };
            }
          });
        },
      },
    ],
  });
  if (options.staticOnly) {
    const entryOutKey = Object.keys(result.metafile.outputs).find((key) =>
      key.endsWith("stdin.js"),
    );
    if (!entryOutKey) throw new Error("stdin.js output missing");
    const graph = collectStaticImportGraph(result.metafile, entryOutKey);
    expect(graph.inputs.length).toBeGreaterThan(1);
    return graph;
  }
  const inputs = Object.keys(result.metafile.inputs);
  expect(inputs.length).toBeGreaterThan(1);
  return { inputs, externals: [...externals] };
}

async function runtimeDependencies(entry: string): Promise<string[]> {
  return (await runtimeGraph(entry)).inputs;
}
