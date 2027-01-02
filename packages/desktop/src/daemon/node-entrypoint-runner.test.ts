import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { main } from "./node-entrypoint-runner.mjs";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function resolveUnpackedRunnerRelativePath(): string {
  const builderConfig = readFileSync(path.join(desktopRoot, "electron-builder.yml"), "utf8");
  const match = /^\s*-\s*(dist\/daemon\/node-entrypoint-runner\.[^\s]+)\s*$/m.exec(builderConfig);
  if (!match?.[1]) {
    throw new Error("Missing unpacked node-entrypoint-runner entry in electron-builder.yml");
  }
  return match[1];
}

function compileRunnerToUnpackedDir(unpackedRoot: string): void {
  const tsconfigPath = path.join(desktopRoot, "tsconfig.json");
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, desktopRoot);
  const runnerSource = path.join(desktopRoot, "src", "daemon", "node-entrypoint-runner.mts");

  const program = ts.createProgram([runnerSource], {
    ...parsed.options,
    rootDir: path.join(desktopRoot, "src"),
    outDir: path.join(unpackedRoot, "dist"),
    declaration: false,
    declarationMap: false,
    sourceMap: false,
  });
  const emitResult = program.emit();
  if (emitResult.emitSkipped || emitResult.diagnostics.length > 0) {
    const details = emitResult.diagnostics
      .map((diag) => ts.flattenDiagnosticMessageText(diag.messageText, "\n"))
      .join("\n");
    throw new Error(`Failed to emit node-entrypoint-runner:\n${details}`);
  }
}

declare global {
  // eslint-disable-next-line no-var
  var __PASEO_NODE_ENTRYPOINT_RUNNER_FIXTURE__:
    | {
        argv: string[];
        electronRunAsNode: string | undefined;
        electronNoAttachConsole: string | undefined;
      }
    | undefined;
}

describe("node-entrypoint-runner", () => {
  it("preserves Electron node-mode env before loading the target entrypoint", async () => {
    const originalArgv = process.argv;
    const originalRunAsNode = process.env.ELECTRON_RUN_AS_NODE;
    const originalNoAttachConsole = process.env.ELECTRON_NO_ATTACH_CONSOLE;
    const originalFixture = globalThis.__PASEO_NODE_ENTRYPOINT_RUNNER_FIXTURE__;
    const fixtureDir = mkdtempSync(path.join(tmpdir(), "paseo-node-entrypoint-runner-"));
    const fixturePath = path.join(fixtureDir, "fixture.mjs");
    writeFileSync(
      fixturePath,
      `
globalThis.__PASEO_NODE_ENTRYPOINT_RUNNER_FIXTURE__ = {
  argv: process.argv,
  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,
  electronNoAttachConsole: process.env.ELECTRON_NO_ATTACH_CONSOLE,
};
`,
    );

    process.argv = ["Paseo", "runner", "node-script", fixturePath, "daemon", "start"];
    process.env.ELECTRON_RUN_AS_NODE = "1";
    process.env.ELECTRON_NO_ATTACH_CONSOLE = "1";
    delete globalThis.__PASEO_NODE_ENTRYPOINT_RUNNER_FIXTURE__;

    try {
      await main();

      expect(globalThis.__PASEO_NODE_ENTRYPOINT_RUNNER_FIXTURE__).toEqual({
        argv: ["Paseo", fixturePath, "daemon", "start"],
        electronRunAsNode: "1",
        electronNoAttachConsole: "1",
      });
    } finally {
      process.argv = originalArgv;
      if (originalRunAsNode === undefined) {
        delete process.env.ELECTRON_RUN_AS_NODE;
      } else {
        process.env.ELECTRON_RUN_AS_NODE = originalRunAsNode;
      }
      if (originalNoAttachConsole === undefined) {
        delete process.env.ELECTRON_NO_ATTACH_CONSOLE;
      } else {
        process.env.ELECTRON_NO_ATTACH_CONSOLE = originalNoAttachConsole;
      }
      globalThis.__PASEO_NODE_ENTRYPOINT_RUNNER_FIXTURE__ = originalFixture;
      rmSync(fixtureDir, { recursive: true, force: true });
    }
  });

  it("executes the unpacked runner regardless of an ancestor ESM or CommonJS package.json", () => {
    for (const ancestorModuleType of ["module", "commonjs"] as const) {
      const homeDir = mkdtempSync(path.join(tmpdir(), "paseo-runner-ancestor-pkg-"));
      try {
        // Simulate a per-user install (e.g. %LOCALAPPDATA%/Programs/Paseo under %USERPROFILE%)
        // where an ancestor directory contains a package.json while electron-builder unpacks
        // only the runner into `app.asar.unpacked` without unpacking `package.json`.
        writeFileSync(
          path.join(homeDir, "package.json"),
          JSON.stringify({ type: ancestorModuleType }),
          "utf8",
        );

        const resourcesDir = path.join(
          homeDir,
          "AppData",
          "Local",
          "My Programs",
          "Paseo App",
          "resources",
        );
        const unpackedRoot = path.join(resourcesDir, "app.asar.unpacked");
        compileRunnerToUnpackedDir(unpackedRoot);

        const runnerRelParts = resolveUnpackedRunnerRelativePath().split("/");
        const unpackedRunnerPath = path.join(unpackedRoot, ...runnerRelParts);
        expect(existsSync(unpackedRunnerPath)).toBe(true);

        // Pass a non-normalized `bin/..` path matching bin/paseo.cmd so isMainModule()
        // canonicalization is exercised alongside spaces in the install directory.
        const binDir = path.join(resourcesDir, "bin");
        mkdirSync(binDir, { recursive: true });
        const nonNormalizedRunnerPath = `${binDir}${path.sep}..${path.sep}app.asar.unpacked${path.sep}${runnerRelParts.join(path.sep)}`;

        const resultPath = path.join(homeDir, "result.json");
        const targetEntrypointPath = path.join(homeDir, "target entrypoint.mjs");
        writeFileSync(
          targetEntrypointPath,
          [
            'import { writeFileSync } from "node:fs";',
            `writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({`,
            "  argv: process.argv.slice(1),",
            "  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,",
            "}));",
            "",
          ].join("\n"),
          "utf8",
        );

        const run = spawnSync(
          process.execPath,
          [nonNormalizedRunnerPath, "node-script", targetEntrypointPath, "daemon", "start"],
          {
            cwd: homeDir,
            encoding: "utf8",
            env: {
              ...process.env,
              ELECTRON_RUN_AS_NODE: "1",
            },
          },
        );

        expect({ ancestorModuleType, status: run.status, stderr: run.stderr }).toEqual({
          ancestorModuleType,
          status: 0,
          stderr: "",
        });
        expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual({
          argv: [targetEntrypointPath, "daemon", "start"],
          electronRunAsNode: "1",
        });
      } finally {
        rmSync(homeDir, { recursive: true, force: true });
      }
    }
  });

  it("executes the POSIX CLI shim with spaces in the install path beneath an ancestor ESM package.json", () => {
    if (process.platform === "win32") return;

    const homeDir = mkdtempSync(path.join(tmpdir(), "paseo-shim-ancestor-esm-"));
    try {
      writeFileSync(path.join(homeDir, "package.json"), JSON.stringify({ type: "module" }), "utf8");

      const installDir = path.join(homeDir, "My Apps", "Paseo Desktop");
      const resourcesDir = path.join(installDir, "resources");
      const shimPath = path.join(resourcesDir, "bin", "paseo");
      const unpackedRoot = path.join(resourcesDir, "app.asar.unpacked");
      const cliPackageDir = path.join(resourcesDir, "app.asar", "node_modules", "@getpaseo", "cli");
      const cliEntrypointPath = path.join(cliPackageDir, "dist", "index.js");
      const resultPath = path.join(homeDir, "shim-result.json");

      mkdirSync(path.dirname(shimPath), { recursive: true });
      mkdirSync(path.dirname(cliEntrypointPath), { recursive: true });
      copyFileSync(path.join(desktopRoot, "bin", "paseo"), shimPath);
      chmodSync(shimPath, 0o755);
      symlinkSync(process.execPath, path.join(installDir, "Paseo"));
      compileRunnerToUnpackedDir(unpackedRoot);

      writeFileSync(
        path.join(cliPackageDir, "package.json"),
        JSON.stringify({ name: "@getpaseo/cli", type: "module" }),
        "utf8",
      );
      writeFileSync(
        cliEntrypointPath,
        [
          'import { writeFileSync } from "node:fs";',
          `writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({`,
          "  argv: process.argv.slice(2),",
          "  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,",
          "  paseoNodeEnv: process.env.PASEO_NODE_ENV,",
          "  paseoCli: process.env.PASEO_CLI,",
          "}));",
          "",
        ].join("\n"),
        "utf8",
      );

      const userBinDir = path.join(homeDir, "local bin");
      const symlinkedShim = path.join(userBinDir, "paseo");
      mkdirSync(userBinDir, { recursive: true });
      symlinkSync(shimPath, symlinkedShim);

      const run = spawnSync(symlinkedShim, ["daemon", "status"], {
        cwd: homeDir,
        encoding: "utf8",
      });

      expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual({
        argv: ["daemon", "status"],
        electronRunAsNode: "1",
        paseoNodeEnv: "production",
        paseoCli: shimPath,
      });
    } finally {
      rmSync(homeDir, { recursive: true, force: true });
    }
  });
});
