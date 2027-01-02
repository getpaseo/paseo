import { Command } from "commander";
import {
  readDaemonInstance,
  isSameDaemonInstance,
  DaemonInstanceError,
  retryUnconfirmedTerminalCleanup,
  TerminalCleanupNotConfirmedError,
} from "@getpaseo/server/daemon-control";
import { setTimeout as delay } from "node:timers/promises";
import type { DaemonGetStatusResponse } from "@getpaseo/protocol/messages";
import { connectToDaemon } from "../../utils/client.js";
import { withOutput, type CommandOptions } from "../../output/index.js";
import { resolveCallerAgentId } from "../../utils/caller-agent.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { describeDaemonTarget } from "../../utils/daemon-target.js";
import { parseTimeoutMs, rejectRemovedLaunchFlags } from "./local-daemon.js";

export function daemonRestartCommand(): Command {
  return rejectRemovedLaunchFlags(
    addJsonAndDaemonHostOptions(
      new Command("restart").description(
        "Restart the selected daemon worker, retaining its supervisor launch",
      ),
    ),
  )
    .allowExcessArguments(false)
    .option("--timeout <seconds>", "Replacement readiness deadline (default: 600)")
    .option("--kill-terminals", "Close every terminal instead of keeping them across the restart")
    .action(withOutput(runRestartCommand));
}

type DaemonStatus = DaemonGetStatusResponse["payload"];

export async function runRestartCommand(options: CommandOptions, _command: Command) {
  const target = options.daemonTarget;
  const deadline = Date.now() + parseTimeoutMs(options.timeout);
  const remaining = () => Math.max(1, deadline - Date.now());
  const killTerminals = options.killTerminals === true;
  // The supervisor reaps before the respawn and the replacement retries what that left;
  // anything still named by a closing record survived both. A local caller retries once more
  // itself; a remote one has only what the replacement reports.
  const confirmTerminalsClosed = async (status: DaemonStatus) => {
    if (!killTerminals) return;
    if (target.kind === "instance") {
      await retryUnconfirmedTerminalCleanup(target.home);
      return;
    }
    // Absent on daemons without terminalsSurviveRestart, which have no terminal cleanup.
    const unconfirmed = status.terminalCleanupUnconfirmed ?? [];
    if (unconfirmed.length > 0) throw new TerminalCleanupNotConfirmedError(unconfirmed);
  };
  const instance = target.kind === "instance" ? await readDaemonInstance(target.home) : null;
  async function checkSupervisor() {
    if (target.kind !== "instance") return;
    const current = await readDaemonInstance(target.home);
    if (!current || !instance || !isSameDaemonInstance(instance, current))
      throw new DaemonInstanceError(
        "DAEMON_REPLACED",
        `Supervisor exited or was replaced for ${target.home}.`,
      );
  }
  if (target.kind === "instance" && !instance)
    throw new DaemonInstanceError(
      "DAEMON_NOT_RUNNING",
      `Daemon is not running for ${target.home}.`,
    );
  const client = await connectToDaemon({
    target,
    instance: instance ?? undefined,
    timeout: remaining(),
  });
  let workerPid: number;
  const serverId = client.getLastServerInfoMessage()?.serverId;
  let acknowledged = false;
  try {
    await rejectSelfRestart(client, remaining());
    workerPid = (await client.getDaemonStatus({ timeout: remaining() })).pid;
    await checkSupervisor();
    try {
      await client.restartServer("cli_restart", undefined, {
        timeout: remaining(),
        killTerminals,
      });
      acknowledged = true;
    } catch (error) {
      if (!isReconnectFailure(error)) throw error;
    }
  } finally {
    await client.close();
  }
  let lastError: unknown = "No replacement worker observed";
  while (Date.now() < deadline) {
    try {
      const replacement = await connectToDaemon({
        target,
        instance: instance ?? undefined,
        timeout: Math.min(1_000, remaining()),
      });
      try {
        if (replacement.getLastServerInfoMessage()?.serverId !== serverId)
          throw new Error("Connected peer identity changed");
        // Status probes every provider, so it can take seconds on a healthy worker.
        const status = await replacement.getDaemonStatus({ timeout: remaining() });
        if (status.pid !== workerPid) {
          await checkSupervisor();
          await confirmTerminalsClosed(status);
          return {
            type: "single" as const,
            data: {
              action: "restarted",
              target: describeDaemonTarget(target),
              supervisorPid: instance?.pid ?? null,
              previousWorkerPid: workerPid,
              workerPid: status.pid,
              acknowledged,
            },
            schema: {
              idField: "action" as const,
              columns: [],
              renderHuman: () =>
                `Restarted worker ${workerPid} → ${status.pid} at ${describeDaemonTarget(target)}. Supervisor launch retained.`,
            },
          };
        }
      } finally {
        await replacement.close();
      }
    } catch (error) {
      lastError = error;
      const code = (error as { code?: string } | null)?.code;
      if (code === "DAEMON_REPLACED" || code === "DAEMON_NOT_RUNNING") break;
      if (!isReconnectFailure(error)) throw error;
    }
    await delay(Math.min(100, remaining()));
  }
  throw {
    code: "RESTART_NOT_CONFIRMED",
    message: `Replacement was not confirmed for ${describeDaemonTarget(target)}. Restart acknowledged: ${acknowledged}. Last observation: ${String(lastError)}`,
  };
}

async function rejectSelfRestart(
  client: Awaited<ReturnType<typeof connectToDaemon>>,
  timeout: number,
) {
  const callerAgentId = await resolveCallerAgentId({
    fetchAgent: ({ agentId }) => client.fetchAgent({ agentId, timeout }),
  });
  if (callerAgentId) {
    throw {
      code: "SELF_RESTART",
      message:
        "Restarting this daemon would interrupt the calling agent. After the turn finishes, restart from a separate terminal or from Settings → Host → Daemon in the app.",
    };
  }
}

function isReconnectFailure(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === "object" &&
    "code" in error &&
    [
      "DAEMON_CONNECTION_LOST",
      "DAEMON_REQUEST_TIMEOUT",
      "DAEMON_UNREACHABLE",
      "DAEMON_NOT_READY",
    ].includes(String(error.code)),
  );
}
