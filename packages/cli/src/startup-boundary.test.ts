import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";
import { externalServerExceptThinSubpaths } from "../scripts/build.mjs";
import { collectStaticImportGraph } from "../../../scripts/test-support/static-import-graph.mts";

const packageRoot = fileURLToPath(new URL("..", import.meta.url));
const pkg = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
  version: string;
};

const FORBIDDEN_PATTERNS = [
  /ws-outbound\.aot/,
  /packages\/protocol\/(?:dist|src)\/messages\.[jt]s$/,
  /node_modules\/zod\//,
  /node_modules\/qrcode\//,
  /node_modules\/pngjs\//,
  /node_modules\/ajv\//,
  /node_modules\/yaml\//,
  /node_modules\/mime-db\//,
  /node_modules\/bcryptjs\//,
  /packages\/relay\//,
  /@getpaseo\/relay/,
  /@getpaseo\/server\/network/,
  /packages\/server\/(?:src|dist\/server)\/server\/network\//,
  /node_modules\/chalk\//,
  /node_modules\/@clack\//,
  /persisted-config\.[jt]s$/,
];

async function analyzeEntryStaticGraph(entryRelPath: string): Promise<string[]> {
  const result = await build({
    entryPoints: { entry: path.join(packageRoot, entryRelPath) },
    outdir: path.join(packageRoot, ".tmp-boundary-check"),
    bundle: true,
    splitting: true,
    format: "esm",
    platform: "node",
    target: "node22",
    write: false,
    metafile: true,
    external: ["bufferutil", "utf-8-validate"],
    plugins: [externalServerExceptThinSubpaths],
    logLevel: "silent",
  });

  const entryOutputKey = Object.keys(result.metafile.outputs).find((key) =>
    key.endsWith("/entry.js"),
  );
  if (!entryOutputKey) throw new Error(`Entry output not found for ${entryRelPath}`);
  const graph = collectStaticImportGraph(result.metafile, entryOutputKey);
  return [...graph.inputs, ...graph.externals];
}

function isForbiddenImport(value: string): boolean {
  return FORBIDDEN_PATTERNS.some((pattern) => pattern.test(value));
}

describe("CLI startup import boundary", () => {
  it.each([
    ["CLI entrypoint before the compile cache is on", "src/index.ts"],
    ["CLI program (--version / --help)", "src/run.ts"],
    ["thin agent ls command", "src/commands/agent/ls.ts"],
    ["thin host command", "src/commands/host/index.ts"],
    ["thin provider ls command", "src/commands/provider/ls.ts"],
    ["thin workspace ls command", "src/commands/workspace/ls.ts"],
    ["daemon root command", "src/commands/daemon/index.ts"],
    ["daemon status command", "src/commands/daemon/status.ts"],
  ])(
    "%s does not statically pull forbidden heavy dependencies",
    async (_label, entryRelPath) => {
      const staticInputs = await analyzeEntryStaticGraph(entryRelPath);
      const violations = staticInputs.filter(isForbiddenImport);
      expect(violations).toEqual([]);
    },
    30_000,
  );

  const distEntry = path.join(packageRoot, "dist/index.js");

  it.skipIf(!existsSync(distEntry))(
    "bundled CLI exposes a programmatic entry for desktop passthrough",
    () => {
      const runnerUrl = pathToFileURL(path.join(packageRoot, "dist/run.js")).href;
      const script = `
        import { runCli } from ${JSON.stringify(runnerUrl)};
        process.exitCode = await runCli(["--help"]);
      `;
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
      });

      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("Usage: paseo");
    },
  );

  it.skipIf(!existsSync(distEntry))(
    "bundled classifier loads synchronously from CommonJS, as the desktop main process does",
    () => {
      const classifierPath = path.join(packageRoot, "dist/classify.js");
      const script = `
        const { classifyInvocation } = require(${JSON.stringify(classifierPath)});
        console.log(JSON.stringify(classifyInvocation({ argv: ["--help"], cwd: process.cwd() })));
      `;
      const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });

      expect(run.status, run.stderr).toBe(0);
      expect(JSON.parse(run.stdout)).toEqual({ kind: "cli", argv: ["--help"] });
    },
  );

  it.skipIf(!existsSync(distEntry))(
    "bundled dist/index.js serves --version without loading heavy modules at runtime",
    () => {
      const script = `
        import { writeSync } from "node:fs";
        import { registerHooks } from "node:module";
        const loaded = [];
        registerHooks({
          load(url, context, nextLoad) {
            loaded.push(url);
            return nextLoad(url, context);
          },
        });
        process.on("exit", () => {
          if (loaded.length > 0) {
            writeSync(2, loaded.map((url) => "LOAD:" + url + "\\n").join(""));
          }
        });
        process.argv = ["node", "paseo", "--version"];
        await import(${JSON.stringify(distEntry)});
      `;
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf8",
      });

      expect(run.status).toBe(0);
      expect(run.stdout.trim()).toBe(pkg.version);
      const loadedFileUrls = run.stderr
        .split("\n")
        .filter((line) => line.startsWith("LOAD:"))
        .map((line) => line.slice("LOAD:".length))
        .filter((url) => url.startsWith("file://"));
      expect(loadedFileUrls.length).toBeGreaterThan(0);
      // The entry resolves the Paseo home for the compile cache before it loads run.js, and
      // sharing daemon-endpoints with the lazy proxy chunk splits one existing protocol chunk.
      expect(loadedFileUrls.length).toBeLessThan(14);
      const forbiddenLoaded = loadedFileUrls.filter(isForbiddenImport);
      expect(forbiddenLoaded).toEqual([]);
    },
  );
});
