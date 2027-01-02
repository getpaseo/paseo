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
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const desktopRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readAsarUnpackEntries(configYaml: string): string[] {
  const entries: string[] = [];
  let inAsarUnpack = false;
  for (const rawLine of configYaml.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "");
    if (!inAsarUnpack) {
      if (/^asarUnpack:\s*$/.test(line)) {
        inAsarUnpack = true;
      }
      continue;
    }
    if (/^\S/.test(line)) {
      break;
    }
    const item = /^\s+-\s+(.+?)\s*$/.exec(line);
    if (item?.[1]) {
      entries.push(item[1].replace(/^["']|["']$/g, ""));
    }
  }
  return entries;
}

function resolveUnpackedRunnerRelativePath(): string {
  const builderConfig = readFileSync(path.join(desktopRoot, "electron-builder.yml"), "utf8");
  const entry = readAsarUnpackEntries(builderConfig).find((item) =>
    /^dist\/daemon\/node-entrypoint-runner\.[^\s]+$/.test(item),
  );
  if (!entry) {
    throw new Error("Missing unpacked node-entrypoint-runner entry in electron-builder.yml");
  }
  return entry;
}

function compileRunner(outRoot: string): string {
  const tsconfigPath = path.join(desktopRoot, "tsconfig.json");
  const configFile = ts.readConfigFile(tsconfigPath, ts.sys.readFile);
  if (configFile.error) {
    throw new Error(ts.flattenDiagnosticMessageText(configFile.error.messageText, "\n"));
  }
  const parsed = ts.parseJsonConfigFileContent(configFile.config, ts.sys, desktopRoot);
  const runnerSource = path.resolve(desktopRoot, "src", "daemon", "node-entrypoint-runner.mts");
  const projectFiles = new Set(parsed.fileNames.map((filePath) => path.resolve(filePath)));
  if (!projectFiles.has(runnerSource)) {
    throw new Error(`${runnerSource} is not included in packages/desktop/tsconfig.json`);
  }

  const program = ts.createProgram([runnerSource], {
    ...parsed.options,
    rootDir: path.join(desktopRoot, "src"),
    outDir: path.join(outRoot, "dist"),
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

  const emittedRunnerPath = path.join(outRoot, ...resolveUnpackedRunnerRelativePath().split("/"));
  if (!existsSync(emittedRunnerPath)) {
    throw new Error(`Expected emitted runner at ${emittedRunnerPath}`);
  }
  return emittedRunnerPath;
}

function writeTargetRecorderScript(targetPath: string, resultPath: string): void {
  writeFileSync(
    targetPath,
    [
      'import { writeFileSync } from "node:fs";',
      `writeFileSync(${JSON.stringify(resultPath)}, JSON.stringify({`,
      "  argv: process.argv.slice(1),",
      "  electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE,",
      "  electronNoAttachConsole: process.env.ELECTRON_NO_ATTACH_CONSOLE,",
      "  paseoNodeEnv: process.env.PASEO_NODE_ENV,",
      "  paseoCli: process.env.PASEO_CLI,",
      "}));",
      "",
    ].join("\n"),
    "utf8",
  );
}

function createCleanSubprocessEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  delete env.PASEO_NODE_ENV;
  delete env.PASEO_CLI;
  return { ...env, ...overrides };
}

describe("node-entrypoint-runner", () => {
  let compiledRoot: string;
  let compiledRunnerPath: string;
  let runnerRelParts: string[];

  beforeAll(() => {
    runnerRelParts = resolveUnpackedRunnerRelativePath().split("/");
    compiledRoot = mkdtempSync(path.join(tmpdir(), "paseo-compiled-runner-"));
    compiledRunnerPath = compileRunner(compiledRoot);
  });

  afterAll(() => {
    rmSync(compiledRoot, { recursive: true, force: true });
  });

  it("preserves Electron node-mode env and executes regardless of an ancestor ESM or CommonJS package.json", () => {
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
        const unpackedRunnerPath = path.join(resourcesDir, "app.asar.unpacked", ...runnerRelParts);
        mkdirSync(path.dirname(unpackedRunnerPath), { recursive: true });
        copyFileSync(compiledRunnerPath, unpackedRunnerPath);

        // Pass a non-normalized `bin/..` path matching bin/paseo.cmd alongside spaces in the install directory.
        const binDir = path.join(resourcesDir, "bin");
        mkdirSync(binDir, { recursive: true });
        const nonNormalizedRunnerPath = `${binDir}${path.sep}..${path.sep}app.asar.unpacked${path.sep}${runnerRelParts.join(path.sep)}`;

        const resultPath = path.join(homeDir, "result.json");
        const targetEntrypointPath = path.join(homeDir, "target entrypoint.mjs");
        writeTargetRecorderScript(targetEntrypointPath, resultPath);

        const run = spawnSync(
          process.execPath,
          [nonNormalizedRunnerPath, "node-script", targetEntrypointPath, "daemon", "start"],
          {
            cwd: homeDir,
            encoding: "utf8",
            env: createCleanSubprocessEnv({
              ELECTRON_RUN_AS_NODE: "1",
              ELECTRON_NO_ATTACH_CONSOLE: "1",
            }),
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
          electronNoAttachConsole: "1",
        });
      } finally {
        rmSync(homeDir, { recursive: true, force: true });
      }
    }
  });

  it.skipIf(process.platform === "win32")(
    "executes the POSIX CLI shim with spaces in the install path beneath an ancestor ESM package.json",
    () => {
      const homeDir = mkdtempSync(path.join(tmpdir(), "paseo-shim-ancestor-esm-"));
      try {
        writeFileSync(
          path.join(homeDir, "package.json"),
          JSON.stringify({ type: "module" }),
          "utf8",
        );

        const installDir = path.join(homeDir, "My Apps", "Paseo Desktop");
        const resourcesDir = path.join(installDir, "resources");
        const shimPath = path.join(resourcesDir, "bin", "paseo");
        const unpackedRunnerPath = path.join(resourcesDir, "app.asar.unpacked", ...runnerRelParts);
        const cliPackageDir = path.join(
          resourcesDir,
          "app.asar",
          "node_modules",
          "@getpaseo",
          "cli",
        );
        const cliEntrypointPath = path.join(cliPackageDir, "dist", "index.js");
        const resultPath = path.join(homeDir, "shim-result.json");

        mkdirSync(path.dirname(shimPath), { recursive: true });
        mkdirSync(path.dirname(unpackedRunnerPath), { recursive: true });
        mkdirSync(path.dirname(cliEntrypointPath), { recursive: true });
        copyFileSync(path.join(desktopRoot, "bin", "paseo"), shimPath);
        chmodSync(shimPath, 0o755);
        symlinkSync(process.execPath, path.join(installDir, "Paseo"));
        copyFileSync(compiledRunnerPath, unpackedRunnerPath);

        writeFileSync(
          path.join(cliPackageDir, "package.json"),
          JSON.stringify({ name: "@getpaseo/cli", type: "module" }),
          "utf8",
        );
        writeTargetRecorderScript(cliEntrypointPath, resultPath);

        const userBinDir = path.join(homeDir, "local bin");
        const symlinkedShim = path.join(userBinDir, "paseo");
        mkdirSync(userBinDir, { recursive: true });
        symlinkSync(shimPath, symlinkedShim);

        const run = spawnSync(symlinkedShim, ["daemon", "status"], {
          cwd: homeDir,
          encoding: "utf8",
          env: createCleanSubprocessEnv(),
        });

        expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: "" });
        expect(JSON.parse(readFileSync(resultPath, "utf8"))).toEqual({
          argv: [cliEntrypointPath, "daemon", "status"],
          electronRunAsNode: "1",
          paseoNodeEnv: "production",
          paseoCli: shimPath,
        });
      } finally {
        rmSync(homeDir, { recursive: true, force: true });
      }
    },
  );
});
