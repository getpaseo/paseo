import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { fileURLToPath } from "url";
import { concurrently, type Command } from "concurrently";
import dotenv from "dotenv";

dotenv.config({
  path: fileURLToPath(new URL("../.env", import.meta.url)),
  quiet: true,
});

const daemonRunnerEntry = fileURLToPath(new URL("./supervisor-entrypoint.ts", import.meta.url));

const args = process.argv.slice(2);
// concurrently signals entire command trees, including detached descendants.
// Give it the dependency watchers. The daemon supervisor owns worker shutdown.
const watchers = args.includes("--watch-dependencies")
  ? concurrently(
      [
        {
          command: "npm run watch:protocol",
          name: "protocol",
          prefixColor: "yellow",
        },
        {
          command: "npm run watch:client",
          name: "client",
          prefixColor: "blue",
        },
      ],
      {
        cwd: fileURLToPath(new URL("../../../", import.meta.url)),
        killOthersOn: ["success", "failure"],
      },
    )
  : null;
const supervisorArgs = [
  ...process.execArgv,
  daemonRunnerEntry,
  "--dev",
  ...args.filter((arg) => arg !== "--watch-dependencies"),
];

// tsc --watch rewrites every dist file on its first build. A worker that starts
// during that build imports half-written modules, so wait for it to finish.
function firstBuild(watcher: Command): Promise<void> {
  return new Promise((resolve) => {
    let tail = "";
    const subscription = watcher.stdout.subscribe((chunk) => {
      tail = (tail + chunk.toString()).slice(-200);
      if (!tail.includes("Watching for file changes")) return;
      subscription.unsubscribe();
      resolve();
    });
  });
}

const watchersBuilt = watchers ? Promise.all(watchers.commands.map(firstBuild)) : Promise.resolve();

function exitCodeForSignal(signal: NodeJS.Signals): number {
  return signal === "SIGINT" ? 130 : 1;
}

let supervisor: ChildProcess | null = null;
let stopping = false;
let lostWatchers = false;

function supervisorRunning(): boolean {
  return supervisor !== null && supervisor.exitCode === null && supervisor.signalCode === null;
}

function forwardSignal(signal: NodeJS.Signals): void {
  if (!supervisor) {
    void finish(exitCodeForSignal(signal));
    return;
  }
  if (!supervisorRunning() || supervisor.killed) return;
  stopping = true;
  supervisor.kill(signal);
}

const watchersStopped = watchers?.result.catch(() => undefined);
function handleWatchersStopped(): void {
  if (stopping) return;
  lostWatchers = true;
  if (supervisorRunning()) forwardSignal("SIGTERM");
  else void finish(1);
}
void watchersStopped?.then(handleWatchersStopped);

async function finish(exitCode: number): Promise<void> {
  stopping = true;
  watchers?.commands.forEach((watcher) => watcher.kill());
  await watchersStopped;
  process.exit(lostWatchers ? 1 : exitCode);
}

// The supervisor handles SIGINT/SIGTERM itself and needs time to drain the
// worker gracefully. Keep this wrapper alive until the supervisor exits so npm
// does not release the shell while the daemon is still logging final shutdown.
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

function startSupervisor(): void {
  if (stopping) return;
  supervisor = spawn(process.execPath, supervisorArgs, {
    stdio: "inherit",
    env: {
      ...process.env,
      PASEO_LOG_FORMAT: process.env.PASEO_LOG_FORMAT ?? "pretty",
    },
  });

  supervisor.on("error", (error) => {
    process.stderr.write(`Failed to start daemon supervisor: ${error.message}\n`);
    void finish(1);
  });

  supervisor.on("exit", (code, signal) => {
    void finish(code ?? (signal ? exitCodeForSignal(signal) : 1));
  });
}

void watchersBuilt.then(startSupervisor);
