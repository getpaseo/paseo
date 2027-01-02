import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createIsolatedTestDaemonEnv } from "./isolated-daemon-env.mjs";

const SERVER_ROOT = fileURLToPath(new URL("../../", import.meta.url));
const SUPERVISOR_ENTRY = path.join(SERVER_ROOT, "scripts/supervisor-entrypoint.ts");
const DIAGNOSTIC_LIMIT = 20_000;

export interface IsolatedSupervisor {
  process: ChildProcess;
  // Recent console output and daemon log, for failure messages.
  diagnostics: () => string;
}

// Launches the dev supervisor on its own home with network services off. No PASEO_ variable from
// `env` reaches it.
export function spawnIsolatedSupervisor({
  home,
  env = process.env,
  entry = SUPERVISOR_ENTRY,
  execArgv = ["--import", "tsx"],
  args = ["--dev", "--no-relay"],
}: {
  home: string;
  env?: NodeJS.ProcessEnv;
  entry?: string;
  execArgv?: string[];
  args?: string[];
}): IsolatedSupervisor {
  const withoutPaseo = Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith("PASEO_")),
  );
  const supervisor = spawn(process.execPath, [...execArgv, entry, ...args], {
    cwd: SERVER_ROOT,
    env: {
      ...createIsolatedTestDaemonEnv(withoutPaseo, home),
      PASEO_HOME: home,
      PASEO_LISTEN: "127.0.0.1:0",
      PASEO_RELAY_ENABLED: "false",
      PASEO_NODE_INSPECT: "0",
      PASEO_LOCAL_SPEECH_AUTO_DOWNLOAD: "0",
      PASEO_DICTATION_ENABLED: "0",
      PASEO_VOICE_MODE_ENABLED: "0",
      CI: "true",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const capture = (chunk: Buffer) => {
    output = (output + String(chunk)).slice(-DIAGNOSTIC_LIMIT);
  };
  supervisor.stdout.on("data", capture);
  supervisor.stderr.on("data", capture);

  return {
    process: supervisor,
    diagnostics: () => {
      const logPath = path.join(home, "daemon.log");
      const log = existsSync(logPath) ? readFileSync(logPath, "utf8").slice(-DIAGNOSTIC_LIMIT) : "";
      return `supervisor exit code ${supervisor.exitCode}:\n${output}\ndaemon.log:\n${log}`;
    },
  };
}
