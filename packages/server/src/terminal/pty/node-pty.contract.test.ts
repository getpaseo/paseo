import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach } from "vitest";
import { isPlatform } from "../../test-utils/platform.js";
import {
  buildTcpTestProgramScript,
  probeTcpPort,
  stopTcpTestProgramByPortFile,
  waitForTcpPortFile,
} from "../../test-utils/tcp-test-program.js";
import { createTempDirSync, removeTempDir } from "../../test-utils/temp-dir.js";
import { createNodePtyBackend } from "./index.js";
import {
  assertExactManyLinesOutput,
  assertExactUtf8Output,
  assertScreenRenderedManyLinesOutput,
  assertScreenRenderedUtf8Output,
  describePtyContract,
  type LivePtyContractProgram,
} from "./testing/pty-contract.js";

const tempDirs: string[] = [];
let portCounter = 0;

function nextTempDir(): string {
  const dir = createTempDirSync("paseo-pty-contract-", { cleanup: "manual" });
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await removeTempDir(dir);
    }
  }
});

function buildEnv(): Record<string, string> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
}

function createTcpBackedProgram(
  dir: string,
  options: { ignoreSighup: boolean },
): LivePtyContractProgram {
  const portFile = join(dir, `program-${++portCounter}.port`);
  const script = buildTcpTestProgramScript(portFile, {
    ignoreSighup: options.ignoreSighup,
    body: 'server.on("listening", () => process.stdout.write("READY\\n"));',
  });
  let cachedPort: number | null = null;
  return {
    command: process.execPath,
    args: ["-e", script],
    async isAlive() {
      if (cachedPort === null) {
        if (!existsSync(portFile)) {
          cachedPort = await waitForTcpPortFile(portFile, 5_000);
        } else {
          cachedPort = Number(readFileSync(portFile, "utf8"));
        }
      }
      return (await probeTcpPort(cachedPort)) === "alive";
    },
    async cleanup() {
      await stopTcpTestProgramByPortFile(portFile).catch(() => {});
    },
  };
}

describePtyContract("node-pty backend contract", () => {
  const windows = isPlatform("win32");
  const cwd = nextTempDir();
  const backend = createNodePtyBackend();

  return {
    backend,
    cwd,
    env: buildEnv(),
    largeInputBytes: windows ? 20_000 : 1_000_000,
    assertManyLinesOutput: windows
      ? assertScreenRenderedManyLinesOutput
      : assertExactManyLinesOutput,
    assertUtf8Output: windows ? assertScreenRenderedUtf8Output : assertExactUtf8Output,
    programs: {
      forever: () => createTcpBackedProgram(cwd, { ignoreSighup: false }),
      stubborn: () => createTcpBackedProgram(cwd, { ignoreSighup: true }),
      manyLines: (count) => ({
        command: process.execPath,
        args: [
          "-e",
          `for (let i = 0; i < ${count}; i += 1) console.log("line-" + i); console.log("LAST");`,
        ],
      }),
      exitWith: (code) => ({
        command: process.execPath,
        args: ["-e", `process.exit(${code})`],
      }),
      reportSize: () => ({
        command: process.execPath,
        args: [
          "-e",
          'const report = () => console.log("SIZE=" + process.stdout.columns + "x" + process.stdout.rows); process.stdout.on("resize", report); setTimeout(report, 100); setInterval(() => {}, 1000);',
        ],
      }),
      utf8Burst: ({ chunk, repeat }) => ({
        command: process.execPath,
        args: ["-e", `process.stdout.write(${JSON.stringify(chunk)}.repeat(${repeat}) + "END");`],
      }),
      countStdin: (targetBytes) => ({
        command: process.execPath,
        args: [
          "-e",
          `process.stdin.setRawMode(true); let received = 0; process.stdin.on("data", (d) => { received += d.length; if (received >= ${targetBytes}) console.log("GOT=" + received); }); process.stdout.write("READY\\n");`,
        ],
      }),
      echoArgv: (argv) => ({
        command: process.execPath,
        args: ["-e", "console.log(JSON.stringify(process.argv.slice(1)))", "--", ...argv],
      }),
      missing: () => ({
        command: windows ? "C:\\no\\such\\paseo-missing.exe" : "/no/such/paseo-missing",
        args: [],
      }),
    },
  };
});
