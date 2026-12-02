import { Command } from "commander";
import { DaemonConnectionError } from "@getpaseo/client/internal/daemon-client-core";
import {
  readDaemonInstance,
  readDaemonConfigSummary,
  isSameDaemonInstance,
  DaemonInstanceError,
} from "@getpaseo/server/daemon-control";
import {
  connectToDaemon,
  defaultConnectTimeout,
  buildDaemonConnectionCommandError,
} from "../../utils/client.js";
import { withOutput, toCommandError, type CommandOptions } from "../../output/index.js";
import { addJsonAndDaemonHostOptions } from "../../utils/command-options.js";
import { describeDaemonTarget, type DaemonTarget } from "../../utils/daemon-target.js";
import type { DaemonRelayStatus } from "@getpaseo/protocol/messages";
import { describeRelayStatus } from "./relay-status.js";
import { parseTimeoutMs } from "./local-daemon.js";

/** Live fields of a status report. Only `relay` has its own human rendering. */
type LiveStatus = Record<string, unknown> & { relay?: DaemonRelayStatus | null };

export function daemonStatusCommand(): Command {
  return addJsonAndDaemonHostOptions(
    new Command("status").description("Observe the selected daemon and its published endpoint"),
  )
    .allowExcessArguments(false)
    .option("--timeout <seconds>", "Probe deadline in seconds (overrides the adaptive default)")
    .action(withOutput(runStatusCommand));
}

export async function runStatusCommand(options: CommandOptions, _command: Command) {
  const target = options.daemonTarget;
  const timeoutMs = options.timeout === undefined ? undefined : parseTimeoutMs(options.timeout);
  const instance = target.kind === "instance" ? await readDaemonInstance(target.home) : null;
  const local =
    target.kind === "instance"
      ? await localStatus(target.home, instance)
      : { host: describeDaemonTarget(target) };
  const timeout =
    timeoutMs ?? defaultConnectTimeout(target, target.kind === "endpoint" ? undefined : 1_500);
  const observed: LiveStatus =
    target.kind === "endpoint" || instance?.listen
      ? await probeDaemonStatus({ target, instance, local, timeout })
      : { connectedDaemon: "not_probed" };
  const data: LiveStatus = { ...local, ...observed };
  return {
    type: "single" as const,
    data,
    schema: {
      idField: () => "daemon",
      columns: [],
      renderHuman: () =>
        Object.entries(data)
          .filter(([, value]) => value !== undefined)
          .map(([key, value]) => {
            if (key === "relay" && data.relay) return describeRelayStatus(data.relay);
            return `${key}: ${typeof value === "object" ? JSON.stringify(value) : value}`;
          })
          .join("\n"),
    },
  };
}

async function tryConnectDaemon({
  target,
  instance,
  timeout,
}: {
  target: DaemonTarget;
  instance: Awaited<ReturnType<typeof readDaemonInstance>>;
  timeout: number;
}) {
  try {
    const client = await connectToDaemon({
      target,
      instance: instance ?? undefined,
      timeout,
    });
    return { client, connectedDaemon: "unreachable", note: undefined };
  } catch (error) {
    const failure = buildDaemonConnectionCommandError({ target, error });
    if (target.kind === "endpoint") throw failure;
    let connectedDaemon = "unreachable";
    if (failure.code === "AUTH_REQUIRED") {
      connectedDaemon = "auth_required";
    } else if (failure.code === "AUTH_FAILED") {
      connectedDaemon = "auth_failed";
    }
    return { client: undefined, connectedDaemon, note: failure.message };
  }
}

async function probeDaemonStatus({
  target,
  instance,
  local,
  timeout,
}: {
  target: DaemonTarget;
  instance: Awaited<ReturnType<typeof readDaemonInstance>>;
  local: Record<string, unknown>;
  timeout: number;
}) {
  const connection = await tryConnectDaemon({ target, instance, timeout });
  if (!connection.client)
    return { connectedDaemon: connection.connectedDaemon, note: connection.note };
  const client = connection.client;
  let connectedDaemon = connection.connectedDaemon;
  let note: string | undefined = connection.note;
  let live: LiveStatus = {};
  try {
    let requestError: unknown;
    const status = await client.getDaemonStatus({ timeout }).catch((error: unknown) => {
      requestError = error;
      return null;
    });
    // Recheck even when the RPC times out before combining local and live observations.
    const current = target.kind === "instance" ? await readDaemonInstance(target.home) : null;
    if (instance && (!current || !isSameDaemonInstance(instance, current)))
      throw new DaemonInstanceError(
        "DAEMON_REPLACED",
        "Supervisor exited or was replaced during status observation.",
      );
    const info = client.getLastServerInfoMessage();
    live = { serverId: info?.serverId, daemonVersion: info?.version };
    connectedDaemon = client.isConnected ? "reachable" : "unreachable";
    if (!status) {
      const failure = toCommandError(requestError);
      note = `Status details unavailable (${failure.code}): ${failure.message}`;
      if (
        target.kind === "endpoint" ||
        !client.isConnected ||
        !(requestError instanceof DaemonConnectionError) ||
        requestError.code !== "DAEMON_REQUEST_TIMEOUT"
      ) {
        throw { ...failure, message: note, details: { ...local, ...live, connectedDaemon } };
      }
    } else {
      live = {
        ...live,
        daemonVersion: status.version,
        workerPid: status.pid,
        daemonNode: status.nodePath,
        providers: status.providers,
        relay: status.relay,
        tailscale: status.tailscale,
        extraListeners: status.extraListeners,
        ...(status.terminalsUnavailable ? { terminals: status.terminalsUnavailable } : {}),
        terminalCleanupUnconfirmed: status.terminalCleanupUnconfirmed,
      };
    }
  } finally {
    await client.close();
  }
  return { ...live, connectedDaemon, note };
}

async function localStatus(home: string, instance: Awaited<ReturnType<typeof readDaemonInstance>>) {
  let localDaemon = "stopped";
  if (instance) localDaemon = instance.listen ? "running" : "not_ready";
  const { configuredListen, logPath } = await readDaemonConfigSummary(home);
  return {
    home,
    pid: instance?.pid ?? null,
    startedAt: instance?.startedAt ?? null,
    listen: instance?.listen ?? null,
    ownerEndpoint: instance?.ownerEndpoint,
    serverId: instance?.serverId ?? undefined,
    hostname: instance?.hostname ?? null,
    configuredListen,
    localDaemon,
    desktopManaged: instance?.desktopManaged === true,
    logPath,
  };
}
