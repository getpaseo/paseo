import { type ChildProcess, execFile, fork, type ForkOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import * as zod from "zod";
import { ZodError } from "zod";
import { probeTcpEndpoint, waitForProcessExit } from "../../test-utils/process-probe.js";
import { withTimeout } from "../../utils/promise-timeout.js";
import {
  CompileStallBreaker,
  PluginCompileSkippedError,
  PluginCompileTimeoutError,
  PluginCompiler,
  compilePlugin,
  compileDirectoryPlugin,
  resolveExistingAsarUnpackedEsbuildBinary,
  unpackedEsbuildBinaryFromPackageDir,
} from "./compiler.js";

const asarEsbuildDir = path.join("Resources", "app.asar", "node_modules", "esbuild");
const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) =>
        rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }),
      ),
  );
});

describe("asar esbuild binary resolution", () => {
  it("rewrites an asar package path to the unpacked platform binary", () => {
    expect(unpackedEsbuildBinaryFromPackageDir(asarEsbuildDir, "darwin", "arm64")).toBe(
      path.join(
        "Resources",
        "app.asar.unpacked",
        "node_modules",
        "@esbuild",
        "darwin-arm64",
        "bin",
        "esbuild",
      ),
    );
    expect(unpackedEsbuildBinaryFromPackageDir(asarEsbuildDir, "win32", "x64")).toBe(
      path.join(
        "Resources",
        "app.asar.unpacked",
        "node_modules",
        "@esbuild",
        "win32-x64",
        "esbuild.exe",
      ),
    );
  });

  it("ignores package paths that are not inside app.asar", () => {
    expect(
      unpackedEsbuildBinaryFromPackageDir(path.join("node_modules", "esbuild"), "darwin", "arm64"),
    ).toBeNull();
  });

  it("returns null when the unpacked binary is missing", () => {
    expect(
      resolveExistingAsarUnpackedEsbuildBinary(asarEsbuildDir, "darwin", "arm64", () => false),
    ).toBeNull();
  });

  it("returns the unpacked path when the binary exists", () => {
    expect(
      resolveExistingAsarUnpackedEsbuildBinary(asarEsbuildDir, "linux", "x64", () => true),
    ).toBe(
      path.join(
        "Resources",
        "app.asar.unpacked",
        "node_modules",
        "@esbuild",
        "linux-x64",
        "bin",
        "esbuild",
      ),
    );
  });
});

async function createSplitPlugin(): Promise<{
  directory: string;
  client: string;
  server: string;
}> {
  // Keep the platform's original spelling (including Windows short names) in symlink
  // targets. Only diagnostic expectations use canonical paths.
  const directory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-compiler-"));
  temporaryDirectories.push(directory);
  await Promise.all([
    mkdir(path.join(directory, "client")),
    mkdir(path.join(directory, "server")),
    mkdir(path.join(directory, "shared")),
  ]);
  const client = path.join(directory, "index.client.tsx");
  const server = path.join(directory, "index.server.ts");
  await Promise.all([
    writeFile(
      path.join(directory, "shared", "labels.ts"),
      `export const clientLabel = "Client contribution";
export const serverLabel = "Server contribution";`,
    ),
    writeFile(
      path.join(directory, "client", "surface.tsx"),
      `import { Text } from "react-native";
import { clientLabel } from "../shared/labels";
export function Surface() { return <Text>{clientLabel}</Text>; }`,
    ),
    writeFile(
      path.join(directory, "server", "handler.ts"),
      `import { serverLabel } from "../shared/labels";
export function handler() { return { label: serverLabel }; }`,
    ),
    writeFile(
      client,
      `import { Surface } from "./client/surface";
export default function contribute(client) {
  client.addSurface("main", Surface);
  return () => undefined;
}`,
    ),
    writeFile(
      server,
      `import { handler } from "./server/handler";
export default function contribute(server) {
  server.handle({ name: "probe" }, handler);
  return () => undefined;
}`,
    ),
  ]);
  return { directory, client, server };
}

async function createRootAlias(directory: string): Promise<string> {
  const aliases = await mkdtemp(path.join(tmpdir(), "paseo-plugin-root-alias-"));
  temporaryDirectories.push(aliases);
  const rootAlias = path.join(aliases, "plugin");
  await symlink(directory, rootAlias, process.platform === "win32" ? "junction" : "dir");
  return rootAlias;
}

describe("plugin runtime entries", () => {
  it("builds the same server bundle from unrelated launch directories", async () => {
    const { directory, server } = await createSplitPlugin();
    const launchDirectory = path.join(directory, "unrelated", "cli");
    await mkdir(launchDirectory, { recursive: true });

    const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const compiler = new URL("./compiler.ts", import.meta.url).href;
    const script = `
      const { compilePlugin } = await import(${JSON.stringify(compiler)});
      const { serverBundle } = await compilePlugin({ client: null, server: process.argv[1] });
      process.stdout.write(serverBundle);
    `;
    const args = ["--import", tsx, "--input-type=module", "--eval", script, server];
    const run = promisify(execFile);
    const [fromPlugin, fromUnrelated] = await Promise.all([
      run(process.execPath, args, { cwd: directory }),
      run(process.execPath, args, { cwd: launchDirectory }),
    ]);

    expect(fromPlugin.stdout).toContain("Server contribution");
    expect(fromUnrelated.stdout).toBe(fromPlugin.stdout);
  }, 15_000);

  it.each([
    'import type { AgentTimelineItem, ToolCallDetail } from "@getpaseo/protocol/agent-types"; export type Detail = ToolCallDetail; export type Item = AgentTimelineItem;',
    'import { type AgentTimelineItem } from "@getpaseo/protocol/agent-types"; export type Item = AgentTimelineItem;',
    'export type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";',
    'export type Item = import("@getpaseo/protocol/agent-types").AgentTimelineItem;',
    'export type { AgentAttachment } from "@getpaseo/protocol/messages";',
  ])("compiles protocol types without local dependencies: %s", async (typeSource) => {
    const entries = await createSplitPlugin();
    await writeFile(
      path.join(entries.directory, "shared", "labels.ts"),
      `${typeSource}\nexport const clientLabel = "Client contribution"; export const serverLabel = "Server contribution";`,
    );

    const result = await compilePlugin(entries);

    expect(result.clientBundle).toContain("Client contribution");
    expect(result.serverBundle).toContain("Server contribution");
    expect(result.clientBundle).not.toContain("@getpaseo/protocol");
    expect(result.serverBundle).not.toContain("@getpaseo/protocol");
  });

  it("still requires local dependencies for protocol runtime imports", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.server,
      'import { TOOL_CALL_ICON_NAMES } from "@getpaseo/protocol/agent-types"; export default () => TOOL_CALL_ICON_NAMES;',
    );

    await expect(compilePlugin(entries)).rejects.toThrow(
      'Could not resolve "@getpaseo/protocol/agent-types"',
    );
  });

  it("still rejects missing third-party type dependencies", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.client,
      'import type { Item } from "missing-types"; export default (item: Item) => item;',
    );

    await expect(compilePlugin(entries)).rejects.toThrow(
      'Could not resolve type dependency "missing-types"',
    );
  });

  it.each([
    "react",
    "react/jsx-runtime",
    "react-native",
    "@getpaseo/plugin/client",
    "@getpaseo/plugin/client/ui",
  ])("rejects %s from server code", async (specifier) => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.server,
      `import * as value from "${specifier}"; export default function contribute() { return value; }`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow("client-only module");
  });

  it.each([
    "@getpaseo/plugin/server",
    "@getpaseo/plugin/server/provider",
    "@getpaseo/plugin/server/acp",
  ])("rejects %s from client code", async (specifier) => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.client,
      `import * as value from "${specifier}"; export default function contribute() { return value; }`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow("server-only module");
  });

  it.each([
    "react",
    "node:fs",
    "fs",
    "@getpaseo/plugin/client",
    "@getpaseo/plugin/server",
    "../client/surface",
    "../server/handler",
  ])("rejects %s from shared code", async (specifier) => {
    const entries = await createSplitPlugin();
    await writeFile(
      path.join(entries.directory, "shared/labels.ts"),
      `import * as value from "${specifier}"; export const clientLabel = value; export const serverLabel = value;`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow("plugin shared");
  });

  it.each([
    { target: "client", dependency: "react" },
    { target: "server", dependency: "node:fs" },
    { target: "server", dependency: "@getpaseo/plugin/server/provider" },
  ] as const)(
    "rejects a shared dependency reaching $dependency in the $target bundle",
    async ({ target, dependency }) => {
      const entries = await createSplitPlugin();
      const dependencyDirectory = path.join(entries.directory, "node_modules/impure");
      await mkdir(dependencyDirectory, { recursive: true });
      await writeFile(
        path.join(dependencyDirectory, "package.json"),
        JSON.stringify({ name: "impure", main: "index.js" }),
      );
      await writeFile(path.join(dependencyDirectory, "index.js"), `export * from "${dependency}";`);
      await writeFile(
        path.join(entries.directory, "shared/labels.ts"),
        `import * as value from "impure"; export const clientLabel = value; export const serverLabel = value;`,
      );
      await expect(
        compilePlugin({
          client: target === "client" ? entries.client : null,
          server: target === "server" ? entries.server : null,
        }),
      ).rejects.toThrow("plugin shared");
    },
  );

  it.each([
    'import type { PluginClientContext } from "@getpaseo/plugin/client"; export type Context = PluginClientContext;',
    'export type { PluginClientContext } from "@getpaseo/plugin/client";',
    'export type Context = import("@getpaseo/plugin/client").PluginClientContext;',
    'import { type PluginClientContext } from "@getpaseo/plugin/client"; export type Context = PluginClientContext;',
    'import type { ComponentType } from "react"; export type Component = ComponentType;',
  ])("rejects runtime-owned types in shared code: %s", async (typeSource) => {
    const entries = await createSplitPlugin();
    await writeFile(
      path.join(entries.directory, "shared/labels.ts"),
      typeSource + '\nexport const clientLabel = "client"; export const serverLabel = "server";',
    );
    await expect(compilePlugin(entries)).rejects.toThrow("plugin shared");
  });

  it.each([{ types: "./index.d.ts" }, { exports: { ".": { types: "./index.d.ts" } } }])(
    "accepts declaration-only dependencies: %j",
    async (manifest) => {
      const entries = await createSplitPlugin();
      const dependency = path.join(entries.directory, "node_modules/neutral-types");
      await mkdir(dependency, { recursive: true });
      await writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "neutral-types", ...manifest }),
      );
      await writeFile(
        path.join(dependency, "index.d.ts"),
        "export type JsonValue = string | number | boolean | null;",
      );
      await writeFile(
        path.join(entries.directory, "shared/labels.ts"),
        'import type { JsonValue } from "neutral-types"; export const clientLabel: JsonValue = "client"; export const serverLabel: JsonValue = "server";',
      );
      const result = await compilePlugin(entries);
      expect(result.clientBundle).toContain('"client"');
      expect(result.serverBundle).toContain('"server"');
      expect(result.clientBundle).not.toContain("neutral-types");
    },
  );

  it("accepts a declaration import used only as a type without import type", async () => {
    const entries = await createSplitPlugin();
    const dependency = path.join(entries.directory, "node_modules/neutral-types");
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "neutral-types", types: "./index.d.ts" }),
    );
    await writeFile(path.join(dependency, "index.d.ts"), "export type Value = string;");
    await writeFile(
      path.join(entries.directory, "shared/labels.ts"),
      'import { Value } from "neutral-types"; export const clientLabel: Value = "client"; export const serverLabel: Value = "server";',
    );
    await expect(compilePlugin(entries)).resolves.toMatchObject({
      clientBundle: expect.any(String),
      serverBundle: expect.any(String),
    });
    await writeFile(
      path.join(entries.directory, "shared/labels.ts"),
      'import { Value } from "neutral-types"; export const clientLabel = Value; export const serverLabel = Value;',
    );
    await expect(compilePlugin(entries)).rejects.toThrow('Could not resolve "neutral-types"');
  });

  it("preserves guarded optional requires in server dependencies", async () => {
    const entries = await createSplitPlugin();
    const dependency = path.join(entries.directory, "node_modules/optional-helper");
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "optional-helper", main: "index.js" }),
    );
    await writeFile(
      path.join(dependency, "index.js"),
      'let value = "fallback"; try { value = require("missing-accelerator"); } catch {} module.exports = value;',
    );
    await writeFile(entries.server, 'import value from "optional-helper"; export default value;');
    await expect(compilePlugin({ client: null, server: entries.server })).resolves.toMatchObject({
      serverBundle: expect.stringContaining("fallback"),
    });
    await writeFile(
      path.join(dependency, "index.js"),
      'module.exports = require("missing-accelerator");',
    );
    await expect(compilePlugin({ client: null, server: entries.server })).rejects.toThrow(
      'Could not resolve "missing-accelerator"',
    );
  });

  it.each(["path", "types"])(
    "checks declaration reference %s directives",
    async (referenceKind) => {
      const entries = await createSplitPlugin();
      const dependency = path.join(entries.directory, "node_modules/typed-helper");
      const referencedDirectory =
        referenceKind === "path"
          ? dependency
          : path.join(entries.directory, "node_modules/@types/referenced-helper");
      await mkdir(dependency, { recursive: true });
      await mkdir(referencedDirectory, { recursive: true });
      await writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "typed-helper", types: "index.d.ts" }),
      );
      await writeFile(
        path.join(dependency, "index.d.ts"),
        `/// <reference ${referenceKind}="${referenceKind === "path" ? "./context.d.ts" : "referenced-helper"}" />
export type Value = string;`,
      );
      const referencedFile = path.join(
        referencedDirectory,
        referenceKind === "path" ? "context.d.ts" : "index.d.ts",
      );
      await writeFile(
        referencedFile,
        'export type { PluginClientContext } from "@getpaseo/plugin/client";',
      );
      await writeFile(
        path.join(entries.directory, "shared/labels.ts"),
        'import type { Value } from "typed-helper"; export const clientLabel: Value = "client"; export const serverLabel: Value = "server";',
      );
      await expect(compilePlugin(entries)).rejects.toThrow("plugin shared");
      await writeFile(referencedFile, "export type Neutral = string;");
      await expect(compilePlugin(entries)).resolves.toMatchObject({
        clientBundle: expect.any(String),
        serverBundle: expect.any(String),
      });
    },
  );

  it.each([
    { name: "import 'node' with Node types installed", source: 'import "node";', nodeTypes: true },
    { name: "import 'node' without Node types", source: 'import "node";', nodeTypes: false },
    {
      name: "a node: builtin unknown to the host",
      source: 'import type { Future } from "node:paseo-future-builtin";',
      nodeTypes: false,
    },
  ])("treats Node declarations as host types in server dependencies: $name", async (fixture) => {
    const entries = await createSplitPlugin();
    const dependency = path.join(entries.directory, "node_modules/image-codec");
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "image-codec", main: "index.js", types: "index.d.ts" }),
    );
    await writeFile(path.join(dependency, "index.js"), 'module.exports = "decoded";');
    await writeFile(
      path.join(dependency, "index.d.ts"),
      `${fixture.source}\ndeclare const value: string;\nexport = value;`,
    );
    if (fixture.nodeTypes) {
      const nodeTypes = path.join(entries.directory, "node_modules/@types/node");
      await mkdir(nodeTypes, { recursive: true });
      await writeFile(
        path.join(nodeTypes, "package.json"),
        JSON.stringify({ name: "@types/node", types: "index.d.ts" }),
      );
      await writeFile(
        path.join(nodeTypes, "index.d.ts"),
        'declare module "node:paseo-future-builtin" { export * from "node:stream"; }\nimport type { Future } from "node:paseo-future-builtin";',
      );
    }
    await writeFile(entries.server, 'import value from "image-codec"; export default value;');

    await expect(compilePlugin({ client: null, server: entries.server })).resolves.toMatchObject({
      serverBundle: expect.stringContaining("decoded"),
    });
  });

  it("checks the physical owner of type-only symlinks", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      path.join(entries.directory, "server/context.ts"),
      "export type Value = string;",
    );
    await symlink(
      path.join(entries.directory, "server/context.ts"),
      path.join(entries.directory, "shared/context.ts"),
    );
    await writeFile(
      path.join(entries.directory, "shared/labels.ts"),
      'import type { Value } from "./context"; export const clientLabel: Value = "client"; export const serverLabel: Value = "server";',
    );
    await expect(compilePlugin(entries)).rejects.toThrow("server-only module");
  });

  it("resolves type-only path aliases from the plugin tsconfig", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      path.join(entries.directory, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: { baseUrl: ".", paths: { "shared-types": ["shared/types.ts"] } },
      }),
    );
    await writeFile(path.join(entries.directory, "shared/types.ts"), "export type Value = string;");
    await writeFile(
      path.join(entries.directory, "shared/labels.ts"),
      'import type { Value } from "shared-types"; export const clientLabel: Value = "client"; export const serverLabel: Value = "server";',
    );
    await expect(compilePlugin(entries)).resolves.toMatchObject({
      clientBundle: expect.any(String),
      serverBundle: expect.any(String),
    });
    await writeFile(
      path.join(entries.directory, "shared/types.ts"),
      'export type { PluginClientContext as Value } from "@getpaseo/plugin/client";',
    );
    await expect(compilePlugin(entries)).rejects.toThrow("plugin shared");
  });

  it.each([
    { specifier: "@getpaseo/plugin/client", importKind: "import type" },
    { specifier: "@getpaseo/plugin/server", importKind: "import type" },
    { specifier: "@getpaseo/plugin/client", importKind: "import" },
    { specifier: "@getpaseo/plugin/server", importKind: "import" },
  ])(
    "rejects transitive declaration dependencies on $specifier through $importKind",
    async ({ specifier, importKind }) => {
      const entries = await createSplitPlugin();
      const dependency = path.join(entries.directory, "node_modules/typed-helper");
      await mkdir(dependency, { recursive: true });
      await writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "typed-helper", main: "index.js", types: "index.d.ts" }),
      );
      await writeFile(path.join(dependency, "index.js"), "export {};");
      await writeFile(
        path.join(dependency, "index.d.ts"),
        'export type { Context } from "./context";',
      );
      const context = specifier.endsWith("client") ? "PluginClientContext" : "PluginServerContext";
      await writeFile(
        path.join(dependency, "context.d.ts"),
        `export type { ${context} as Context } from "${specifier}";`,
      );
      await writeFile(
        path.join(entries.directory, "shared/labels.ts"),
        `${importKind} { Context } from "typed-helper"; export type Value = Context; export const clientLabel = "client"; export const serverLabel = "server";`,
      );
      await expect(compilePlugin(entries)).rejects.toThrow("plugin shared");
    },
  );

  it("checks files reached only through type imports", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      path.join(entries.directory, "shared/types.ts"),
      'export type { PluginClientContext } from "@getpaseo/plugin/client";',
    );
    await writeFile(
      path.join(entries.directory, "shared/labels.ts"),
      'export type { PluginClientContext } from "./types"; export const clientLabel = "client"; export const serverLabel = "server";',
    );
    await expect(compilePlugin(entries)).rejects.toThrow("plugin shared");
  });

  it.each([
    "@paseo/plugin",
    "@getpaseo/plugin/react-native",
    "@getpaseo/plugin/ui",
    "@getpaseo/plugin/provider",
    "@getpaseo/plugin/acp",
    "@getpaseo/plugin/host",
  ])("rejects retired entry %s", async (specifier) => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.server,
      `import * as sdk from "${specifier}"; export default function contribute() { return sdk; }`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow(specifier);
  });

  it("builds each runtime from its own entry and shares neutral modules", async () => {
    const entries = await createSplitPlugin();

    const { clientBundle, serverBundle } = await compilePlugin(entries);

    expect(clientBundle).toContain("Client contribution");
    expect(clientBundle).not.toContain("Server contribution");
    expect(serverBundle).toContain("Server contribution");
    expect(serverBundle).not.toContain("Client contribution");
  });

  it.each(["main", "module"])(
    "builds a dependency that declares only %s into both runtimes",
    async (field) => {
      const entries = await createSplitPlugin();
      const dependency = path.join(entries.directory, "node_modules/legacy-entry");
      await mkdir(dependency, { recursive: true });
      await writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "legacy-entry", [field]: "lib/entry.js" }),
      );
      await mkdir(path.join(dependency, "lib"));
      await writeFile(
        path.join(dependency, "lib/entry.js"),
        'exports.label = "legacy entry contribution";',
      );
      await writeFile(
        path.join(entries.directory, "shared/labels.ts"),
        'import { label } from "legacy-entry"; export const clientLabel = label; export const serverLabel = label;',
      );

      const { clientBundle, serverBundle } = await compilePlugin(entries);

      expect(clientBundle).toContain("legacy entry contribution");
      expect(serverBundle).toContain("legacy entry contribution");
    },
  );

  it("uses the automatic JSX runtime without a React import", async () => {
    const entries = await createSplitPlugin();
    const { clientBundle } = await compilePlugin(entries);
    expect(clientBundle).toContain("react/jsx-runtime");
    expect(clientBundle).not.toContain("React.createElement");
  });

  it("imports an SVG file from a runtime directory as its markup", async () => {
    const entries = await createSplitPlugin();
    const svg = '<svg viewBox="0 0 24 24"><path d="M4 4h16v16H4z" /></svg>';
    await writeFile(path.join(entries.directory, "client", "icon.svg"), svg);
    await writeFile(
      entries.client,
      `import icon from "./client/icon.svg";
export default function contribute(client) {
  client.addCommandCenterItem({ id: "open", title: "Open", icon: { svg: icon }, context: "global", onSelect() {} });
  return () => undefined;
}`,
    );
    const { clientBundle } = await compilePlugin(entries);
    const registered: unknown[] = [];
    const exports = new Function(`return ${clientBundle}`)()(() => undefined);
    exports.default({ addCommandCenterItem: (item: unknown) => registered.push(item) });
    expect(registered).toMatchObject([{ icon: { svg } }]);
  });

  it("lowers async callbacks before Hermes evaluates the client bundle", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.client,
      `export default async function contribute() {
  await Promise.resolve();
  return () => undefined;
}`,
    );
    const { clientBundle } = await compilePlugin(entries);
    expect(clientBundle).not.toContain("async function contribute");
    expect(clientBundle).toContain("__async");
  });

  it("reduces client bytes while preserving registration and leaving server output readable", async () => {
    const entries = await createSplitPlugin();
    const source = `import { z } from "zod";
const commandSchema = z.object({ id: z.string(), title: z.string() });
export default function contribute(client) {
  const command = commandSchema.parse({ id: "open", title: "Open – plugin" });
  client.addCommandCenterItem({
    ...command,
    icon: "Scan",
    context: "global",
    onSelect() { return Promise.resolve(command.title); },
  });
  return () => undefined;
}`;
    await Promise.all([writeFile(entries.client, source), writeFile(entries.server, source)]);
    const { clientBundle, serverBundle } = await compilePlugin(entries);
    if (clientBundle === null || serverBundle === null) {
      throw new Error("compilePlugin returned no bundle");
    }

    for (const bundle of [clientBundle, serverBundle]) {
      const registered: { id: string; title: string; onSelect: () => Promise<string> }[] = [];
      const exports = new Function(`return ${bundle}`)()((specifier: string) => {
        expect(specifier).toBe("zod");
        return zod;
      });
      const cleanup = exports.default({
        addCommandCenterItem: (command: (typeof registered)[number]) => registered.push(command),
      });
      expect(registered).toMatchObject([{ id: "open", title: "Open – plugin" }]);
      await expect(registered[0]!.onSelect()).resolves.toBe("Open – plugin");
      expect(cleanup()).toBeUndefined();
    }
    expect(Buffer.byteLength(clientBundle)).toBeLessThan(Buffer.byteLength(serverBundle) * 0.9);
    expect(clientBundle.split("").every((char) => char.charCodeAt(0) <= 0x7f)).toBe(true);
    expect(serverBundle).toContain('title: "Open');
  });

  it("retains dependency license notices while minifying executable client code", async () => {
    const entries = await createSplitPlugin();
    const dependency = path.join(entries.directory, "node_modules/licensed-dependency");
    const notice = "Copyright Example Authors. SPDX-License-Identifier: MIT";
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "licensed-dependency", main: "index.js" }),
    );
    await writeFile(
      path.join(dependency, "index.js"),
      `/*! ${notice} */
exports.title = function title(input) {
  const trimmed = input.trim();
  return "Licensed " + trimmed;
};`,
    );
    const source = `import { title } from "licensed-dependency";
export default function contribute() { return title(" plugin "); }`;
    await Promise.all([writeFile(entries.client, source), writeFile(entries.server, source)]);
    const { clientBundle, serverBundle } = await compilePlugin(entries);
    if (clientBundle === null || serverBundle === null) {
      throw new Error("compilePlugin returned no bundle");
    }

    for (const bundle of [clientBundle, serverBundle]) {
      expect(bundle).toContain(notice);
      const exports = new Function(`return ${bundle}`)()(() => {
        throw new Error("The dependency must be bundled");
      });
      expect(exports.default()).toBe("Licensed plugin");
    }
    expect(Buffer.byteLength(clientBundle)).toBeLessThan(Buffer.byteLength(serverBundle) * 0.9);
  });

  it.each(["", "export const key = {};", "export const key = 1, key2 = 2, key3 = 3, from = {};"])(
    "keeps distinct host exports lazy with per-key closures for %s",
    async (bindings) => {
      const entries = await createSplitPlugin();
      await writeFile(
        entries.client,
        `import * as host from "react-native";
${bindings}
export default function contribute() { return [host.first, host.second]; }`,
      );
      const { clientBundle } = await compilePlugin({ client: entries.client, server: null });
      expect(clientBundle).toMatch(/\(k=>\(\)=>from\d*\[k\]\)\(key\d*\)/);

      let throwingReads = 0;
      const host = {
        first: "first export",
        second: "second export",
        get PushNotificationIOS() {
          throwingReads += 1;
          throw new Error("`new NativeEventEmitter()` requires a non-null argument.");
        },
      };
      const factory = new Function(`return ${clientBundle}`)() as (
        require: (specifier: string) => typeof host,
      ) => { default: () => unknown };
      function requireHost(specifier: string): typeof host {
        expect(specifier).toBe("react-native");
        return host;
      }
      const exports = factory(requireHost);
      expect(throwingReads).toBe(0);
      expect(exports.default()).toEqual(["first export", "second export"]);
      expect(throwingReads).toBe(0);
    },
  );

  it("rejects node imports from the client entry", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.client,
      `import { readFile } from "node:fs";
export default function contribute() { void readFile; return () => undefined; }`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow(
      "Node module cannot be imported into the plugin client bundle: node:fs",
    );
  });

  it("rejects server directory imports from the client bundle", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.client,
      `import { handler } from "./server/handler";
export default function contribute() { void handler; return () => undefined; }`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow(
      "server-only module cannot be imported into the plugin client bundle",
    );
  });

  it("rejects client directory imports from the server bundle", async () => {
    const entries = await createSplitPlugin();
    await writeFile(
      entries.server,
      `import { Surface } from "./client/surface";
export default function contribute() { void Surface; return () => undefined; }`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow(
      "client-only module cannot be imported into the plugin server bundle",
    );
  });

  it("rejects modules imported directly from the plugin root", async () => {
    const entries = await createSplitPlugin();
    const helper = path.join(entries.directory, "helper.ts");
    await writeFile(helper, "export const value = 1;");
    await writeFile(
      entries.server,
      `import { value } from "./helper";
export default function contribute() { void value; return () => undefined; }`,
    );
    await expect(compilePlugin(entries)).rejects.toThrow(
      `Plugin modules belong in client/, server/, or shared/: ${path.join(realpathSync.native(entries.directory), "helper")}`,
    );
  });

  it("rejects relative imports that escape the plugin root", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "paseo-plugin-compiler-parent-"));
    temporaryDirectories.push(parent);
    const pluginDirectory = path.join(parent, "plugin");
    const server = path.join(pluginDirectory, "index.server.ts");
    await mkdir(pluginDirectory);
    await Promise.all([
      writeFile(path.join(parent, "secret.ts"), `export const secret = "outside";`),
      writeFile(
        server,
        `import { secret } from "../secret";
export default function contribute() { void secret; return () => undefined; }`,
      ),
    ]);

    await expect(compilePlugin({ client: null, server })).rejects.toThrow(
      `Plugin modules belong in client/, server/, or shared/: ${path.join(realpathSync.native(parent), "secret")}`,
    );
  });

  it("rejects absolute imports from outside the plugin root", async () => {
    const entries = await createSplitPlugin();
    const outsideDirectory = await mkdtemp(path.join(tmpdir(), "paseo-plugin-outside-"));
    temporaryDirectories.push(outsideDirectory);
    const outside = path.join(outsideDirectory, "secret.ts");
    await writeFile(outside, `export const secret = "outside";`);
    await writeFile(
      entries.client,
      `import { secret } from ${JSON.stringify(outside)};
export default function contribute() { void secret; return () => undefined; }`,
    );

    await expect(compilePlugin(entries)).rejects.toThrow(
      `Plugin modules belong in client/, server/, or shared/: ${realpathSync.native(outside)}`,
    );
  });

  it("rejects plugin-authored relative imports that escape into node_modules", async () => {
    const parent = await mkdtemp(path.join(tmpdir(), "paseo-plugin-node-modules-parent-"));
    temporaryDirectories.push(parent);
    const pluginDirectory = path.join(parent, "plugin");
    const server = path.join(pluginDirectory, "index.server.ts");
    const outside = path.join(parent, "node_modules", "secret.ts");
    await Promise.all([mkdir(pluginDirectory), mkdir(path.dirname(outside))]);
    await Promise.all([
      writeFile(outside, `export const secret = "outside";`),
      writeFile(
        server,
        `import { secret } from "../node_modules/secret";
export default function contribute() { void secret; return () => undefined; }`,
      ),
    ]);

    await expect(compilePlugin({ client: null, server })).rejects.toThrow(
      `Plugin modules belong in client/, server/, or shared/: ${path.join(realpathSync.native(parent), "node_modules", "secret")}`,
    );
  });

  it("keeps nested modules owned by their top-level runtime directory", async () => {
    const entries = await createSplitPlugin();
    const nestedClient = path.join(entries.directory, "client", "feature", "server");
    const nestedServer = path.join(entries.directory, "server", "feature", "client");
    const nestedShared = path.join(entries.directory, "shared", "feature");
    await Promise.all([
      mkdir(nestedClient, { recursive: true }),
      mkdir(nestedServer, { recursive: true }),
      mkdir(nestedShared, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(path.join(nestedShared, "value.ts"), `export const value = "shared nested";`),
      writeFile(
        path.join(nestedClient, "value.ts"),
        `export { value } from "../../../shared/feature/value";`,
      ),
      writeFile(
        path.join(nestedServer, "value.ts"),
        `export { value } from "../../../shared/feature/value";`,
      ),
      writeFile(
        entries.client,
        `import { value } from "./client/feature/server/value";
export default function contribute() { void value; return () => undefined; }`,
      ),
      writeFile(
        entries.server,
        `import { value } from "./server/feature/client/value";
export default function contribute() { void value; return () => undefined; }`,
      ),
    ]);

    const { clientBundle, serverBundle } = await compilePlugin(entries);

    expect(clientBundle).toContain("shared nested");
    expect(serverBundle).toContain("shared nested");
  });

  it("does not classify dependency directories as plugin runtime boundaries", async () => {
    const entries = await createSplitPlugin();
    const dependency = path.join(entries.directory, "node_modules", "fixture-dependency");
    await mkdir(path.join(dependency, "client"), { recursive: true });
    await Promise.all([
      writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "fixture-dependency", main: "index.js" }),
      ),
      writeFile(
        path.join(dependency, "index.js"),
        `const { label } = require("./client/label");
module.exports = { label };`,
      ),
      writeFile(
        path.join(dependency, "client", "label.js"),
        `module.exports = { label: "dependency client directory" };`,
      ),
      writeFile(
        entries.server,
        `import { label } from "fixture-dependency";
export default function contribute() {
  void label;
  return () => undefined;
}`,
      ),
    ]);

    const { serverBundle } = await compilePlugin(entries);

    expect(serverBundle).toContain("dependency client directory");
  });

  it("rejects dependency-relative imports that escape into the opposite runtime", async () => {
    const entries = await createSplitPlugin();
    const dependency = path.join(entries.directory, "node_modules", "fixture-dependency");
    await mkdir(dependency, { recursive: true });
    await Promise.all([
      writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "fixture-dependency", main: "index.js" }),
      ),
      writeFile(
        path.join(dependency, "index.js"),
        `module.exports = require("../../server/handler");`,
      ),
      writeFile(
        entries.client,
        `import handler from "fixture-dependency";
export default function contribute() { void handler; return () => undefined; }`,
      ),
    ]);

    await expect(compilePlugin(entries)).rejects.toThrow(
      "server-only module cannot be imported into the plugin client bundle",
    );
  });

  it.each(["file", "directory"])(
    "preserves authored ownership through root and %s aliases",
    async (aliasKind) => {
      const entries = await createSplitPlugin();
      const rootAlias = await createRootAlias(entries.directory);
      const sharedValue = path.join(entries.directory, "shared/value.ts");
      await writeFile(sharedValue, 'export const value = "shared";');
      if (aliasKind === "file") {
        await symlink(sharedValue, path.join(entries.directory, "server/alias.ts"));
      } else {
        await rm(path.join(entries.directory, "server"), { recursive: true });
        await symlink(
          path.join(entries.directory, "shared"),
          path.join(entries.directory, "server"),
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      await writeFile(
        entries.client,
        `export { value } from ${JSON.stringify(path.join(rootAlias, "server", aliasKind === "file" ? "alias.ts" : "value.ts"))};`,
      );
      await expect(compilePlugin({ client: entries.client, server: null })).rejects.toThrow(
        "server-only module",
      );
      await writeFile(
        entries.client,
        `export { value } from ${JSON.stringify(path.join(rootAlias, "shared/value.ts"))};`,
      );
      await expect(compilePlugin({ client: entries.client, server: null })).resolves.toMatchObject({
        clientBundle: expect.stringContaining("shared"),
      });
    },
  );

  it("rejects generated React imports in dependencies reached through shared symlinks", async () => {
    const entries = await createSplitPlugin();
    const rootAlias = await createRootAlias(entries.directory);
    const dependency = path.join(entries.directory, "node_modules/decoration");
    await mkdir(dependency, { recursive: true });
    await writeFile(
      path.join(dependency, "package.json"),
      JSON.stringify({ name: "decoration", main: "index.tsx" }),
    );
    await writeFile(path.join(dependency, "index.tsx"), "export const decoration = <></>;");
    await writeFile(
      path.join(entries.directory, "shared/decoration.ts"),
      'export { decoration } from "decoration";',
    );
    await symlink(
      path.join(rootAlias, "shared/decoration.ts"),
      path.join(entries.directory, "client/decoration.ts"),
    );
    await writeFile(entries.client, 'export { decoration } from "./client/decoration";');
    await expect(compilePlugin({ client: entries.client, server: null })).rejects.toThrow(
      "plugin shared",
    );
  });

  it.each([false, true])("classifies symlink targets through a root alias: %s", async (aliased) => {
    const entries = await createSplitPlugin();
    const targetRoot = aliased ? await createRootAlias(entries.directory) : entries.directory;
    const link = path.join(entries.directory, "client", "handler.ts");
    await symlink(path.join(targetRoot, "server", "handler.ts"), link);
    await writeFile(
      entries.client,
      `import { handler } from "./client/handler";
export default function contribute() { void handler; return () => undefined; }`,
    );

    await expect(compilePlugin(entries)).rejects.toThrow(
      "server-only module cannot be imported into the plugin client bundle",
    );
  });

  it("classifies bare package imports by their canonical target", async () => {
    const entries = await createSplitPlugin();
    const dependency = path.join(entries.directory, "node_modules", "fixture-dependency");
    await mkdir(dependency, { recursive: true });
    await Promise.all([
      writeFile(
        path.join(dependency, "package.json"),
        JSON.stringify({ name: "fixture-dependency", main: "index.js" }),
      ),
      symlink(
        path.join(entries.directory, "server", "handler.ts"),
        path.join(dependency, "index.js"),
      ),
      writeFile(
        entries.client,
        `import { handler } from "fixture-dependency";
export default function contribute() { void handler; return () => undefined; }`,
      ),
    ]);

    await expect(compilePlugin(entries)).rejects.toThrow(
      "server-only module cannot be imported into the plugin client bundle",
    );
  });

  it("allows linked dependencies to resolve within their own package root", async () => {
    const entries = await createSplitPlugin();
    const linkedPackage = await mkdtemp(path.join(tmpdir(), "paseo-plugin-linked-dependency-"));
    temporaryDirectories.push(linkedPackage);
    await mkdir(path.join(entries.directory, "node_modules"));
    await Promise.all([
      writeFile(
        path.join(linkedPackage, "package.json"),
        JSON.stringify({ name: "fixture-dependency", main: "index.js" }),
      ),
      writeFile(path.join(linkedPackage, "index.js"), `module.exports = require("./value");`),
      writeFile(path.join(linkedPackage, "value.js"), `module.exports = "linked dependency";`),
      symlink(
        linkedPackage,
        path.join(entries.directory, "node_modules", "fixture-dependency"),
        process.platform === "win32" ? "junction" : "dir",
      ),
      writeFile(
        entries.server,
        `import value from "fixture-dependency";
export default function contribute() { void value; return () => undefined; }`,
      ),
    ]);

    const { serverBundle } = await compilePlugin(entries);

    expect(serverBundle).toContain("linked dependency");
  });

  it.each([false, true])(
    "rejects plugin manifests as linked roots through an alias: %s",
    async (aliased) => {
      const entries = await createSplitPlugin();
      const targetRoot = aliased ? await createRootAlias(entries.directory) : entries.directory;
      const dependency = path.join(entries.directory, "node_modules", "fixture-dependency");
      const secret = path.join(entries.directory, "secret.ts");
      await mkdir(dependency, { recursive: true });
      await Promise.all([
        writeFile(
          path.join(entries.directory, "package.json"),
          JSON.stringify({ name: "fixture-dependency" }),
        ),
        writeFile(
          path.join(dependency, "package.json"),
          JSON.stringify({ name: "fixture-dependency", main: "index.js" }),
        ),
        writeFile(secret, `export const secret = "plugin root";`),
        symlink(path.join(targetRoot, "secret.ts"), path.join(dependency, "index.js")),
        writeFile(
          entries.client,
          `import { secret } from "fixture-dependency";
export default function contribute() { void secret; return () => undefined; }`,
        ),
      ]);

      await expect(compilePlugin(entries)).rejects.toThrow(
        `Plugin modules belong in client/, server/, or shared/: ${realpathSync.native(secret)}`,
      );
    },
  );

  it("does not let remembered linked roots hide plugin-local runtime boundaries", async () => {
    const entries = await createSplitPlugin();
    const linkedPackage = await mkdtemp(path.join(tmpdir(), "paseo-plugin-linked-boundary-"));
    temporaryDirectories.push(linkedPackage);
    await mkdir(path.join(entries.directory, "node_modules"));
    await Promise.all([
      writeFile(
        path.join(linkedPackage, "package.json"),
        JSON.stringify({ name: "fixture-dependency", main: "index.js" }),
      ),
      writeFile(path.join(linkedPackage, "index.js"), `module.exports = "linked dependency";`),
      writeFile(path.join(linkedPackage, "secret.ts"), `export const secret = "linked secret";`),
      symlink(
        linkedPackage,
        path.join(entries.directory, "node_modules", "fixture-dependency"),
        process.platform === "win32" ? "junction" : "dir",
      ),
      symlink(
        path.join(linkedPackage, "secret.ts"),
        path.join(entries.directory, "server", "linked-secret.ts"),
      ),
      writeFile(
        entries.client,
        `import value from "fixture-dependency";
import { secret } from "./server/linked-secret";
export default function contribute() { void value; void secret; return () => undefined; }`,
      ),
    ]);

    await expect(compilePlugin(entries)).rejects.toThrow(
      "server-only module cannot be imported into the plugin client bundle",
    );
  });

  it("builds a single runtime when the other entry is absent", async () => {
    const entries = await createSplitPlugin();
    const { clientBundle, serverBundle } = await compilePlugin({
      client: entries.client,
      server: null,
    });
    expect(clientBundle).toContain("Client contribution");
    expect(serverBundle).toBeNull();
  });
});

it("preserves esbuild diagnostics across the compiler boundary", async () => {
  const { server } = await createSplitPlugin();
  await writeFile(server, "export default function contribute( {");
  const error = await compilePlugin({ client: null, server }).catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(Error);
  expect(error).toMatchObject({
    name: "Error",
    message: expect.stringContaining("Expected identifier but found end of file"),
    errors: [
      expect.objectContaining({
        text: "Expected identifier but found end of file",
        location: expect.objectContaining({
          line: 1,
          lineText: "export default function contribute( {",
        }),
      }),
    ],
    warnings: [],
  });
  // A failed task does not poison the next build.
  await writeFile(server, 'export default () => "recovered";');
  const bundles = await compilePlugin({ client: null, server });
  expect(bundles.serverBundle).toContain("recovered");
});

it("preserves manifest validation errors across the compiler boundary", async () => {
  const { directory } = await createSplitPlugin();
  await writeFile(path.join(directory, "paseo-plugin.json"), JSON.stringify({ id: 42 }));
  const error = await compileDirectoryPlugin(directory, "0.13.2").catch((cause: unknown) => cause);
  expect(error).toBeInstanceOf(ZodError);
  expect(error).toMatchObject({
    name: "ZodError",
    issues: [expect.objectContaining({ path: ["id"], code: "invalid_type" })],
  });
  await writeFile(path.join(directory, "paseo-plugin.json"), "{");
  await expect(compileDirectoryPlugin(directory, "0.13.2")).rejects.toBeInstanceOf(SyntaxError);
});

it("preserves filesystem error metadata for a missing entry", async () => {
  const { server } = await createSplitPlugin();
  await rm(server);
  await expect(compilePlugin({ client: null, server })).rejects.toMatchObject({
    code: "ENOENT",
    errno: expect.any(Number),
    syscall: "realpath",
    path: server,
  });
});

it("forks the compiler worker with windowsHide enabled", async () => {
  const entries = await createSplitPlugin();
  const observedOptions: Array<ForkOptions | undefined> = [];
  const isolatedCompiler = new PluginCompiler({
    forkWorker: (modulePath, args, options) => {
      observedOptions.push(options);
      return fork(modulePath, args, options);
    },
  });

  const { clientBundle } = await isolatedCompiler.run({
    kind: "entries",
    entries: { client: entries.client, server: null },
  });

  expect(clientBundle).toContain("Client contribution");
  expect(observedOptions).toEqual([
    expect.objectContaining({
      stdio: ["ignore", "inherit", "inherit", "ipc"],
      windowsHide: true,
    }),
  ]);
});

describe("compiler worker pool", () => {
  // Says which task it took, then holds it until the test releases it. Draining releases the held
  // task and every later one.
  const holdingWorker = `
let holding = false;
let draining = false;
process.on("message", (message) => {
  if (message === "drain") draining = true;
  else if (message !== "release") {
    holding = true;
    const data = { pid: process.pid, task: message.directory };
    process.send({ kind: "log", data, message: "accepted" });
  }
  if (holding && (draining || message === "release")) {
    holding = false;
    process.send({ kind: "result" });
  }
});
`;

  async function createHeldCompiler() {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-compiler-worker-"));
    temporaryDirectories.push(directory);
    const modulePath = path.join(directory, "worker.mjs");
    await writeFile(modulePath, holdingWorker);
    const workers: ChildProcess[] = [];
    const accepted: { pid: number; task: string }[] = [];
    let draining = false;
    const compiler = new PluginCompiler({
      forkWorker: (_modulePath, args, options) => {
        const worker = fork(modulePath, args, { ...options, execArgv: [] });
        if (draining) worker.send("drain");
        workers.push(worker);
        return worker;
      },
    });
    const run = (name: string) =>
      compiler.run({ kind: "prepare", directory: name, commands: [], environment: {} }, (data) =>
        accepted.push(data as { pid: number; task: string }),
      );
    const workerHolding = (name: string) => {
      const pid = accepted.find(({ task }) => task === name)?.pid;
      return workers.find((worker) => worker.pid === pid)!;
    };
    const tasks = () => accepted.map(({ task }) => task);
    // Releases everything first, so a failed assertion never leaves close() waiting on a held task.
    const close = async () => {
      draining = true;
      for (const worker of workers) if (worker.connected) worker.send("drain");
      await compiler.close();
    };
    return { workers, run, tasks, workerHolding, close };
  }

  // Records every real worker the compiler forks.
  function observeCompiler(options: { poolSize?: number } = {}) {
    const workers: ChildProcess[] = [];
    const compiler = new PluginCompiler({
      poolSize: options.poolSize,
      forkWorker: (modulePath, args, forkOptions) => {
        const worker = fork(modulePath, args, forkOptions);
        workers.push(worker);
        return worker;
      },
    });
    return { compiler, workers };
  }

  async function clientTask() {
    const entries = await createSplitPlugin();
    return { kind: "entries" as const, entries: { client: entries.client, server: null } };
  }

  const compiled = expect.objectContaining({
    clientBundle: expect.stringContaining("Client contribution"),
  });

  function hasExited(worker: ChildProcess): boolean {
    return worker.exitCode !== null || worker.signalCode !== null;
  }

  it("runs two tasks in parallel by default and queues the rest", async () => {
    const held = await createHeldCompiler();
    try {
      const names = ["one", "two", "three"];
      const results = names.map((name) => held.run(name));

      await expect.poll(held.tasks, { timeout: 10_000 }).toHaveLength(2);
      expect(held.workers).toHaveLength(2);
      expect(held.tasks()).not.toContain("three");

      held.workerHolding("one").send("release");
      await expect.poll(held.tasks, { timeout: 10_000 }).toContain("three");
      held.workerHolding("two").send("release");
      held.workerHolding("three").send("release");

      await expect(Promise.all(results)).resolves.toHaveLength(3);
      expect(held.workers).toHaveLength(2);
    } finally {
      await held.close();
    }
  }, 30_000);

  it("reuses one worker for tasks that do not overlap", async () => {
    const observed = observeCompiler({ poolSize: 3 });
    const task = await clientTask();
    try {
      expect(await observed.compiler.run(task)).toEqual(compiled);
      expect(await observed.compiler.run(task)).toEqual(compiled);

      expect(observed.workers).toHaveLength(1);
    } finally {
      await observed.compiler.close();
    }
  }, 30_000);

  it("fails only the task of a worker that crashes and drains the rest", async () => {
    const held = await createHeldCompiler();
    try {
      const crashed = expect(held.run("crashed")).rejects.toThrow("Plugin compiler worker");
      const survivor = held.run("survivor");
      const queued = held.run("queued");
      await expect.poll(held.tasks, { timeout: 10_000 }).toHaveLength(2);

      held.workerHolding("crashed").kill("SIGKILL");
      await crashed;
      await expect.poll(held.tasks, { timeout: 10_000 }).toContain("queued");
      held.workerHolding("survivor").send("release");
      held.workerHolding("queued").send("release");

      await expect(Promise.all([survivor, queued])).resolves.toHaveLength(2);
    } finally {
      await held.close();
    }
  }, 30_000);

  it("finishes accepted tasks and leaves no worker running once closed", async () => {
    const observed = observeCompiler();
    const task = await clientTask();
    const results = Promise.all(Array.from({ length: 3 }, () => observed.compiler.run(task)));

    await observed.compiler.close();

    // Read before anything else is awaited: close() itself has to leave no worker running.
    expect(observed.workers).toHaveLength(2);
    expect(observed.workers.map(hasExited)).toEqual([true, true]);
    expect(await results).toEqual([compiled, compiled, compiled]);
  }, 30_000);
});

// The app asks a user to allow a plugin again when its clientBundle hash changes, and the daemon
// compiles from source. A change in compiled bytes therefore reaches users as a new prompt.
describe("pinned client bundle hashes", () => {
  const changedBundle =
    "Unchanged plugin source now compiles to a different clientBundle, so users are asked to " +
    "allow their plugins again when they upgrade Paseo. Avoid the output change. If it is " +
    "intended, update the pinned hash and mention the new prompt in the release notes.";

  // esbuild reads the nearest package.json and tsconfig.json. Each fixture brings its own so files
  // above the temporary directory cannot change the output.
  const pluginRoot = {
    "package.json": '{ "name": "pinned-plugin" }',
    "tsconfig.json": '{ "compilerOptions": {} }',
  };

  async function compileClientHash(directory: string, files: Record<string, string>) {
    for (const [name, source] of Object.entries({ ...pluginRoot, ...files })) {
      await mkdir(path.dirname(path.join(directory, name)), { recursive: true });
      await writeFile(path.join(directory, name), source);
    }
    const client = path.join(directory, "index.client.tsx");
    const { clientBundle } = await compilePlugin({ client, server: null });
    return createHash("sha256").update(clientBundle!).digest("hex");
  }

  it.each([
    {
      shape: "a React and plugin SDK UI",
      hash: "90ad850fe71626583c056d6dffacb4db3a94fd63abfba9c19f788cd24b08d4eb",
      files: {
        "index.client.tsx": `import { Counter } from "./client/counter";
export default function contribute(client) {
  client.addSurface("counter", Counter);
  return () => undefined;
}`,
        "client/counter.tsx": `import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useComposer } from "@getpaseo/plugin/client";

export function Counter() {
  const composer = useComposer();
  const [count, setCount] = useState(0);
  return (
    <View>
      <Pressable onPress={() => setCount((value) => value + 1)}>
        <Text>Pressed {count} times</Text>
      </Pressable>
      <Pressable onPress={async () => await composer?.insert("count " + count)}>
        <Text>Share — {count}</Text>
      </Pressable>
    </View>
  );
}`,
      },
    },
    {
      shape: "a bundled CommonJS dependency",
      hash: "32abe17b1967bdf9f581e43fa224721cfc736f49f39bd3639733c7ddb3efa3fe",
      files: {
        "index.client.tsx": `import { formatTitle } from "format-title";
export default function contribute(client) {
  client.addCommandCenterItem({
    id: "open",
    title: formatTitle("open"),
    icon: "Scan",
    context: "global",
    onSelect: () => undefined,
  });
  return () => undefined;
}`,
        "node_modules/format-title/package.json": '{ "name": "format-title", "main": "index.js" }',
        "node_modules/format-title/index.js": `const capitalize = require("./capitalize");
exports.formatTitle = (name) => "Plugin: " + capitalize(name);`,
        "node_modules/format-title/capitalize.js": `module.exports = (name) =>
  name.charAt(0).toUpperCase() + name.slice(1);`,
      },
    },
    {
      // These names make esbuild rename the variables in its CommonJS interop helper.
      shape: "exports that shadow esbuild's interop variables",
      hash: "8ed97d3efe91e7ec89c6be9ea280ff980d9d44f59d43f6bf9a1cb9ac1747e028",
      files: {
        "index.client.tsx": `import * as host from "react-native";
export const key = "key";
export const from = "from";
export default function contribute() {
  return [host.Platform, key, from];
}`,
      },
    },
  ])("keeps the compiled bytes of $shape", async ({ files, hash }) => {
    const root = await mkdtemp(path.join(tmpdir(), "paseo-pinned-plugin-"));
    temporaryDirectories.push(root);

    const bundleHash = await compileClientHash(path.join(root, "plugin"), files);
    const copyHash = await compileClientHash(path.join(root, "copy", "nested", "plugin"), files);

    expect(copyHash, "clientBundle depends on where the plugin directory is").toBe(bundleHash);
    expect(bundleHash, changedBundle).toBe(hash);
  });
});

function readFirstStdoutLine(child: ChildProcess): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      cleanup();
      resolve(buffer.slice(0, newline).trim());
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup();
      reject(
        new Error(
          `Worker exited before signaling readiness (code ${code ?? "null"}, signal ${signal ?? "null"})`,
        ),
      );
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
      child.off("error", onError);
    };
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
    child.once("error", onError);
  });
}

describe("compiler worker deadlines", () => {
  it("times out an unanswered compile, kills the worker process tree, and compiles on a fresh worker", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-compiler-timeout-"));
    temporaryDirectories.push(directory);
    const stalledScript = path.join(directory, "stalled-compiler.cjs");
    const responderScript = path.join(directory, "responder-compiler.cjs");
    const nextPlugin = path.join(directory, "next-plugin.ts");
    await writeFile(
      stalledScript,
      `const { spawn } = require("node:child_process");
const child = spawn(
  process.execPath,
  [
    "-e",
    'const net = require("node:net"); const server = net.createServer(); server.listen(0, "127.0.0.1", () => process.stdout.write(String(server.address().port) + "\\\\n"));',
  ],
  { stdio: ["ignore", "pipe", "ignore"] },
);
child.stdout.once("data", (chunk) => {
  process.stdout.write(JSON.stringify({ pid: child.pid, port: Number(String(chunk).trim()) }) + "\\n");
});
process.on("message", () => {});
`,
    );
    await writeFile(
      responderScript,
      `process.stdout.write("ready\\n");
process.on("message", (task) => {
  if (process.connected) {
    process.send({
      kind: "result",
      value: { clientBundle: null, serverBundle: "fresh worker built " + task.entries.server },
    });
  }
});
`,
    );
    await writeFile(nextPlugin, 'export default () => "next plugin loaded";');

    const stalledWorker = fork(stalledScript, [], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    });
    const freshWorker = fork(responderScript, [], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    });
    let grandchildPid: number | undefined;
    let grandchildPort: number | undefined;
    let grandchildConfirmedDead = false;
    let compiler: PluginCompiler | undefined;

    try {
      const [grandchildLine] = await Promise.all([
        withTimeout(
          readFirstStdoutLine(stalledWorker),
          8_000,
          "Stalled compiler worker did not spawn grandchild",
        ),
        withTimeout(readFirstStdoutLine(freshWorker), 8_000, "Fresh compiler worker did not start"),
      ]);
      const grandchild = JSON.parse(grandchildLine) as { pid: number; port: number };
      grandchildPid = grandchild.pid;
      grandchildPort = grandchild.port;
      expect(Number.isInteger(grandchildPid) && grandchildPid > 0).toBe(true);
      expect(await probeTcpEndpoint(grandchildPort)).toEqual({ status: "accepting" });

      const workerExited = once(stalledWorker, "exit");
      let launches = 0;
      compiler = new PluginCompiler({
        poolSize: 1,
        compileTimeoutMs: 250,
        stopTimeoutMs: 10_000,
        forkWorker: () => {
          launches += 1;
          return launches === 1 ? stalledWorker : freshWorker;
        },
      });

      const failure = await withTimeout(
        compiler
          .run({ kind: "entries", entries: { client: null, server: nextPlugin } })
          .catch((error: unknown) => error),
        2_500,
        "Timed-out compile waited for stuck worker cleanup",
      );
      expect(failure).toBeInstanceOf(PluginCompileTimeoutError);
      expect(failure).toMatchObject({
        name: "PluginCompileTimeoutError",
        timeoutMs: 250,
        message: "Plugin compilation timed out after 0.25 seconds",
      });

      await withTimeout(workerExited, 8_000, "Timed-out compiler worker did not exit");
      await waitForProcessExit({ kind: "tcp", port: grandchildPort }, { timeoutMs: 8_000 });
      grandchildConfirmedDead = true;

      const bundles = await compiler.run({
        kind: "entries",
        entries: { client: null, server: nextPlugin },
      });
      expect(bundles.serverBundle).toBe(`fresh worker built ${nextPlugin}`);
      expect(launches).toBe(2);
    } finally {
      if (stalledWorker.exitCode === null && stalledWorker.signalCode === null) {
        stalledWorker.kill("SIGKILL");
      }
      if (freshWorker.exitCode === null && freshWorker.signalCode === null) {
        freshWorker.kill("SIGKILL");
      }
      await compiler?.close();
      if (grandchildPid !== undefined && !grandchildConfirmedDead) {
        try {
          process.kill(grandchildPid, "SIGKILL");
        } catch {
          // Ignore cleanup race.
        }
      }
    }
  }, 20_000);

  it("bounds waiting for a disconnected worker that never exits", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-compiler-stop-bound-"));
    temporaryDirectories.push(directory);
    const hangingScript = path.join(directory, "hanging-disconnect.cjs");
    const nextPlugin = path.join(directory, "next-plugin.ts");
    await writeFile(
      hangingScript,
      `setInterval(() => {}, 60_000);
process.stdout.write("ready\\n");
process.on("message", () => {
  process.disconnect();
});
`,
    );
    await writeFile(nextPlugin, 'export default () => "recovered after disconnect";');

    const hangingWorker = fork(hangingScript, [], {
      execArgv: [],
      serialization: "advanced",
      stdio: ["ignore", "pipe", "inherit", "ipc"],
    });
    let compiler: PluginCompiler | undefined;

    try {
      await withTimeout(
        readFirstStdoutLine(hangingWorker),
        8_000,
        "Hanging disconnect worker did not start",
      );
      const workerExited = once(hangingWorker, "exit");
      let launches = 0;
      compiler = new PluginCompiler({
        poolSize: 1,
        stopTimeoutMs: 250,
        forkWorker: (modulePath, args, options) => {
          launches += 1;
          return launches === 1 ? hangingWorker : fork(modulePath, args, options);
        },
      });

      await expect(
        withTimeout(
          compiler.run({ kind: "entries", entries: { client: null, server: nextPlugin } }),
          5_000,
          "Compiler waited indefinitely for a disconnected worker to exit",
        ),
      ).rejects.toThrow("Plugin compiler worker disconnected");

      await withTimeout(workerExited, 8_000, "Disconnected compiler worker was not killed");

      const bundles = await compiler.run({
        kind: "entries",
        entries: { client: null, server: nextPlugin },
      });
      expect(bundles.serverBundle).toContain("recovered after disconnect");
      expect(launches).toBe(2);
    } finally {
      if (hangingWorker.exitCode === null && hangingWorker.signalCode === null) {
        hangingWorker.kill("SIGKILL");
      }
      await compiler?.close();
    }
  }, 20_000);

  it("keeps the sibling pool slot compiling when one slot times out and cleans up on close", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-compiler-pool-timeout-"));
    temporaryDirectories.push(directory);
    const stalledScript = path.join(directory, "stalled.cjs");
    const fastScript = path.join(directory, "fast.cjs");
    const pluginA = path.join(directory, "a.ts");
    const pluginB = path.join(directory, "b.ts");
    await writeFile(
      stalledScript,
      'setInterval(() => {}, 60_000); process.on("message", () => {});',
    );
    await writeFile(
      fastScript,
      `setInterval(() => {}, 60_000);
process.on("message", (task) => {
  if (process.connected) {
    process.send({
      kind: "result",
      value: {
        serverBundle: "compiled " + task.entries.server,
        clientBundle: null,
      },
    });
  }
});
`,
    );

    const workers: ChildProcess[] = [];
    let launches = 0;
    const compiler = new PluginCompiler({
      poolSize: 2,
      compileTimeoutMs: 600,
      forkWorker: (_modulePath, _args, options) => {
        launches += 1;
        const script = launches === 1 ? stalledScript : fastScript;
        const worker = fork(script, [], { ...options, execArgv: [] });
        workers.push(worker);
        return worker;
      },
    });

    try {
      let firstSettled = false;
      const first = compiler
        .run({ kind: "entries", entries: { client: null, server: pluginA } })
        .catch((error: unknown) => error)
        .finally(() => {
          firstSettled = true;
        });
      const second = compiler.run({ kind: "entries", entries: { client: null, server: pluginB } });

      // Healthy sibling slot finishes while the stalled slot is still waiting for its timeout.
      expect((await second).serverBundle).toBe(`compiled ${pluginB}`);
      expect(firstSettled).toBe(false);
      expect(await first).toBeInstanceOf(PluginCompileTimeoutError);

      // Both slots (including the timed-out slot on a fresh worker) serve subsequent compiles.
      const [retriedA, retriedB] = await Promise.all([
        compiler.run({ kind: "entries", entries: { client: null, server: pluginA } }),
        compiler.run({ kind: "entries", entries: { client: null, server: pluginB } }),
      ]);
      expect(retriedA.serverBundle).toBe(`compiled ${pluginA}`);
      expect(retriedB.serverBundle).toBe(`compiled ${pluginB}`);
      expect(launches).toBe(3);
    } finally {
      await compiler.close();
      for (const worker of workers) {
        expect(worker.exitCode !== null || worker.signalCode !== null).toBe(true);
      }
    }
  }, 20_000);
});

it("stops compiling only after back-to-back timeouts", async () => {
  const breaker = new CompileStallBreaker();
  const required = breaker.neverSkipping();
  const timeOut = () => Promise.reject(new PluginCompileTimeoutError());
  const attempt = (target: CompileStallBreaker, compile: () => Promise<unknown>) =>
    target.guard(compile).catch((error: unknown) => error);

  await attempt(breaker, timeOut);
  await attempt(breaker, async () => "built");
  await attempt(breaker, timeOut);
  expect(await attempt(breaker, async () => "built")).toBe("built");

  await attempt(breaker, timeOut);
  await attempt(breaker, () => Promise.reject(new Error("syntax error")));
  await attempt(breaker, timeOut);
  expect(await attempt(breaker, async () => "built")).toBe("built");

  await attempt(breaker, timeOut);
  await attempt(breaker, timeOut);
  expect(await attempt(breaker, async () => "built")).toBeInstanceOf(PluginCompileSkippedError);
  // Required view shares the count without skipping and resets it on success.
  expect(await attempt(required, async () => "required-built")).toBe("required-built");
  expect(await attempt(breaker, async () => "built-after-recovery")).toBe("built-after-recovery");
});
