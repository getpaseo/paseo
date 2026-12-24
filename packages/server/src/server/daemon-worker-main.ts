import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { initializeEnvironmentProxy } from "./network/index.js";
import { createPaseoDaemon, formatListenTarget } from "./bootstrap.js";
import { flushCompileCacheAfterReady } from "./compile-cache.js";
import { loadConfig } from "./config.js";
import { resolvePaseoHome } from "./paseo-home.js";
import { createRootLogger } from "./logger.js";
import type { DaemonLifecycleIntent } from "./bootstrap.js";
import { getProcessDiagnostics } from "./process-diagnostics.js";
import { publishWorkerOwnerEndpoint } from "./worker-owner-endpoint.js";
import { startThreadpoolAndDropDefaultSize } from "./daemon-threadpool.js";
import type { DaemonStartupErrorMessage } from "./daemon-startup-error.js";
import { describeWindowsExcludedPort } from "./windows-excluded-port.js";

process.title = "Paseo Daemon";

type SupervisorLifecycleMessage =
  | DaemonStartupErrorMessage
  | {
      type: "paseo:shutdown";
      reason: string;
      keepTerminals: boolean;
    }
  | {
      type: "paseo:ready";
      listen: string;
      serverId: string;
      ownerEndpoint?: string;
    }
  | {
      type: "paseo:restart";
      reason?: string;
      keepTerminals: boolean;
    }
  | {
      type: "paseo:fatal";
      reason: string;
      keepTerminals: false;
    };

interface BootstrapResult {
  paseoHome: string;
  logger: ReturnType<typeof createRootLogger>;
  config: ReturnType<typeof loadConfig>;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (typeof err === "object" && err !== null && "code" in err && err.code === "EPERM") {
      return true;
    }
    return false;
  }
}

function writeWorkerLifecycleLog(
  paseoHome: string,
  message: string,
  fields: Record<string, unknown> = {},
): void {
  try {
    const logPath = path.join(paseoHome, "daemon.log");
    mkdirSync(path.dirname(logPath), { recursive: true });
    appendFileSync(
      logPath,
      `${JSON.stringify({
        level: "warn",
        time: new Date().toISOString(),
        pid: process.pid,
        name: "DaemonWorker",
        msg: message,
        ...fields,
      })}\n`,
      "utf8",
    );
  } catch {
    // Exit-reason logging must never prevent the worker from exiting.
  }
}

function bootstrapFromEnvironment(): BootstrapResult {
  try {
    const paseoHome = resolvePaseoHome();
    const config = loadConfig(paseoHome);
    const logger = createRootLogger({ log: config.log }, { paseoHome, file: false });
    return { paseoHome, logger, config };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
}

function applyCliFlagOverrides(config: ReturnType<typeof loadConfig>): void {
  const configReload = config.configReload;
  if (!configReload) throw new Error("Loaded daemon config is missing reload metadata");
  const cli = (configReload.cli ??= {});
  const override = (configPath: string) => {
    if (!configReload.overrideControlledPaths.includes(configPath)) {
      configReload.overrideControlledPaths.push(configPath);
    }
  };
  if (process.argv.includes("--relay")) {
    config.relayEnabled = true;
    cli.relayEnabled = true;
    override("daemon.relay.enabled");
  }
  if (process.argv.includes("--no-relay")) {
    config.relayEnabled = false;
    cli.relayEnabled = false;
    override("daemon.relay.enabled");
  }
  if (process.argv.includes("--relay-use-tls")) {
    config.relayUseTls = true;
    cli.relayUseTls = true;
    override("daemon.relay.useTls");
  }
  if (process.argv.includes("--no-mcp")) {
    config.mcpEnabled = false;
    if (config.tools) config.tools = { ...config.tools, enabled: false };
    cli.mcpEnabled = false;
    override("daemon.mcp.enabled");
  }
  if (process.argv.includes("--no-inject-mcp")) {
    config.mcpInjectIntoAgents = false;
    if (config.tools) config.tools = { ...config.tools, enabled: false };
    cli.mcpInjectIntoAgents = false;
    override("daemon.mcp.injectIntoAgents");
  }
  if (process.argv.includes("--web-ui")) {
    config.webUi = { ...(config.webUi ?? { distDir: null }), enabled: true };
    cli.webUiEnabled = true;
    override("features.webUi.enabled");
  }
  if (process.argv.includes("--no-web-ui")) {
    config.webUi = { ...(config.webUi ?? { distDir: null }), enabled: false };
    cli.webUiEnabled = false;
    override("features.webUi.enabled");
  }
}

async function main() {
  // First, so nothing spawns or copies process.env while Paseo's size is still in it.
  await startThreadpoolAndDropDefaultSize();
  const { paseoHome, logger, config } = bootstrapFromEnvironment();
  for (const variable of initializeEnvironmentProxy()) {
    writeWorkerLifecycleLog(paseoHome, "Ignoring invalid or unsupported HTTP proxy variable", {
      variable,
    });
  }
  let daemon: Awaited<ReturnType<typeof createPaseoDaemon>> | null = null;
  // COMPAT(legacySupervisorOwnerEndpoint): added in v0.22.0, remove after 2027-06-15.
  let withdrawOwnerEndpoint: (() => Promise<void>) | null = null;
  let shutdownPromise: Promise<number> | null = null;
  let exitHookInstalled = false;

  applyCliFlagOverrides(config);

  const installExitHook = () => {
    if (exitHookInstalled || !shutdownPromise) {
      return;
    }
    exitHookInstalled = true;
    void shutdownPromise.then((exitCode) => {
      process.exit(exitCode);
    });
  };

  const beginShutdown = (
    signal: string,
    options?: {
      reason?: string;
      successExitCode?: number;
      keepTerminals?: boolean;
    },
  ) => {
    const reason = options?.reason ?? `worker_received_${signal}`;
    // Signals mean "stop and close terminals"; only an explicit keep request keeps them.
    const keepTerminals = options?.keepTerminals === true;
    if (!shutdownPromise) {
      logger.info(
        { signal, reason, keepTerminals, ...getProcessDiagnostics() },
        `${signal} received, shutting down gracefully...`,
      );

      shutdownPromise = (async () => {
        const forceExit = setTimeout(() => {
          logger.warn(
            { signal, reason, ...getProcessDiagnostics() },
            "Forcing shutdown - HTTP server didn't close in time",
          );
          process.exit(1);
        }, 10000);

        try {
          if (!daemon) {
            logger.error("Shutdown requested before daemon initialization completed");
            clearTimeout(forceExit);
            return 1;
          }
          try {
            await daemon.stop({ keepTerminals });
          } finally {
            // Withdrawn only once the owner listener is closed, as paseo.pid keeps
            // ownerEndpoint until the worker exits under a supervisor that publishes it.
            await withdrawOwnerEndpoint?.().catch((err: unknown) => {
              logger.warn({ err }, "Failed to withdraw the worker owner endpoint");
            });
          }
          clearTimeout(forceExit);
          logger.info("Server closed");
          return options?.successExitCode ?? 0;
        } catch (err) {
          clearTimeout(forceExit);
          logger.error({ err }, "Shutdown failed");
          return 1;
        }
      })();
    } else {
      logger.info(
        { signal, reason, ...getProcessDiagnostics() },
        `${signal} received while shutdown is already in progress`,
      );
    }

    installExitHook();
  };

  const sendSupervisorLifecycleMessage = (message: SupervisorLifecycleMessage): boolean => {
    if (typeof process.send !== "function") {
      return false;
    }
    try {
      process.send(message);
      return true;
    } catch (err) {
      logger.error({ err, message }, "Failed to send lifecycle IPC message to supervisor");
      return false;
    }
  };

  const handleLifecycleIntent = (intent: DaemonLifecycleIntent) => {
    if (intent.type === "fatal") {
      const fields = {
        reason: intent.reason,
        keepTerminals: intent.keepTerminals,
      };
      logger.fatal(fields, "Fatal daemon error; shutting down without restart");
      const sent = sendSupervisorLifecycleMessage({
        type: "paseo:fatal",
        reason: intent.reason,
        keepTerminals: false,
      });
      recordLifecycleIntentDispatched(intent.type, fields);
      if (sent) {
        return;
      }
      beginShutdown("fatal lifecycle intent", {
        reason: intent.reason,
        successExitCode: 1,
        keepTerminals: false,
      });
      return;
    }
    const fields = {
      clientId: intent.clientId,
      requestId: intent.requestId,
      reason: intent.reason,
      keepTerminals: intent.keepTerminals,
    };
    if (intent.type === "shutdown") {
      logger.warn(fields, "Shutdown requested via websocket");
      const sent = sendSupervisorLifecycleMessage({
        type: "paseo:shutdown",
        reason: intent.reason,
        keepTerminals: intent.keepTerminals,
      });
      recordLifecycleIntentDispatched(intent.type, fields);
      if (sent) {
        return;
      }
      beginShutdown("shutdown lifecycle intent", {
        reason: intent.reason,
        keepTerminals: intent.keepTerminals,
      });
      return;
    }

    logger.warn(fields, "Restart requested via websocket");
    const sent = sendSupervisorLifecycleMessage({
      type: "paseo:restart",
      ...(intent.reason ? { reason: intent.reason } : {}),
      keepTerminals: intent.keepTerminals,
    });
    recordLifecycleIntentDispatched(intent.type, fields);
    if (sent) {
      return;
    }
    beginShutdown("restart lifecycle intent", {
      reason: intent.reason,
      successExitCode: 0,
      keepTerminals: intent.keepTerminals,
    });
  };

  // Written straight to daemon.log: the pino stream goes through the supervisor's pipe, which
  // a paused or busy supervisor does not drain. Tests synchronize on this line.
  const recordLifecycleIntentDispatched = (type: string, fields: Record<string, unknown>) => {
    writeWorkerLifecycleLog(paseoHome, "Lifecycle intent dispatched", { type, ...fields });
  };

  const installSupervisorLivenessGuard = () => {
    if (typeof process.send !== "function") {
      return;
    }

    const supervisorPid = process.ppid;
    let lastSupervisorHeartbeatAt = Date.now();
    let supervisorExitRequested = false;
    const exitAfterSupervisorLoss = (reason: string) => {
      if (supervisorExitRequested) {
        return;
      }
      supervisorExitRequested = true;

      writeWorkerLifecycleLog(paseoHome, "Supervisor liveness lost; worker exiting", {
        reason,
        ...getProcessDiagnostics(),
        supervisorPid,
        currentParentPid: process.ppid,
        ipcConnected: typeof process.connected === "boolean" ? process.connected : null,
        heartbeatAgeMs: Date.now() - lastSupervisorHeartbeatAt,
      });

      // The supervisor owns the worker's stdout/stderr pipes. Once it is gone,
      // logging during graceful shutdown can block on the broken pipe and leave
      // the daemon orphaned, so supervisor loss is a hard process boundary.
      process.exit(0);
    };

    process.on("message", (message: unknown) => {
      if (typeof message !== "object" || message === null || !("type" in message)) {
        return;
      }
      const type = (message as { type?: unknown }).type;
      if (type === "paseo:supervisor-heartbeat") {
        lastSupervisorHeartbeatAt = Date.now();
        return;
      }
      if (type === "paseo:graceful-shutdown") {
        const { reason, keepTerminals } = message as { reason?: unknown; keepTerminals?: unknown };
        beginShutdown("Supervisor shutdown request", {
          reason: typeof reason === "string" ? reason : "supervisor_requested_shutdown",
          keepTerminals: keepTerminals === true,
        });
      }
    });
    process.on("disconnect", () => exitAfterSupervisorLoss("ipc_disconnect_event"));

    const timer = setInterval(() => {
      const ipcConnected = typeof process.connected === "boolean" ? process.connected : true;
      const heartbeatExpired = Date.now() - lastSupervisorHeartbeatAt > 3500;
      const supervisorChanged = process.ppid !== supervisorPid;

      if (ipcConnected === false) {
        exitAfterSupervisorLoss("ipc_disconnected");
        return;
      }
      if (supervisorChanged) {
        exitAfterSupervisorLoss("supervisor_parent_pid_changed");
        return;
      }
      if (heartbeatExpired && !isPidAlive(supervisorPid)) {
        exitAfterSupervisorLoss("supervisor_pid_dead");
      }
    }, 1000);
    timer.unref();
  };

  installSupervisorLivenessGuard();

  try {
    daemon = await createPaseoDaemon(
      {
        ...config,
        onLifecycleIntent: handleLifecycleIntent,
      },
      logger,
    );
  } catch (err) {
    logger.fatal({ err }, "Daemon bootstrap failed");
    throw err;
  }

  try {
    await daemon.start();
    const listenTarget = daemon.getListenTarget();
    const listen = formatListenTarget(listenTarget);
    if (!listen) {
      throw new Error("Daemon did not expose a listen target after startup");
    }
    const ownerEndpoint = daemon.getOwnerEndpoint();
    if (ownerEndpoint && typeof process.send === "function") {
      // COMPAT(legacySupervisorOwnerEndpoint): added in v0.22.0, remove after 2027-06-15.
      // Published before readiness so a supervisor that drops ownerEndpoint never exposes a
      // listener that local commands cannot reach.
      withdrawOwnerEndpoint = await publishWorkerOwnerEndpoint(paseoHome, {
        ownerEndpoint,
        serverId: daemon.getServerId(),
        supervisorPid: process.ppid,
      }).catch((err: unknown) => {
        logger.warn({ err }, "Failed to publish the worker owner endpoint");
        return null;
      });
    }
    sendSupervisorLifecycleMessage({
      type: "paseo:ready",
      listen,
      serverId: daemon.getServerId(),
      ...(ownerEndpoint ? { ownerEndpoint } : {}),
    });
    flushCompileCacheAfterReady();
  } catch (err) {
    const message = await describeWindowsExcludedPort({ error: err });
    if (message) {
      sendSupervisorLifecycleMessage({ type: "paseo:startup-error", message });
      logger.fatal({ err, startupError: message }, "Daemon failed to start listening");
    } else {
      logger.fatal({ err }, "Daemon failed to start listening");
    }
    throw err;
  }

  process.on("SIGTERM", () => beginShutdown("SIGTERM"));
  process.on("SIGINT", () => beginShutdown("SIGINT"));

  process.on("uncaughtException", (err) => {
    logger.fatal({ err }, "Uncaught exception — daemon crashing");
    exitAfterPinoFlush();
  });

  process.on("unhandledRejection", (reason) => {
    logger.fatal({ err: reason }, "Unhandled promise rejection — daemon crashing");
    exitAfterPinoFlush();
  });
}

// Give pino async streams a moment to flush the fatal log entry to daemon.log
// before the process exits. Without this, the last few entries that explain
// why the daemon crashed can be lost.
function exitAfterPinoFlush(): void {
  setTimeout(() => process.exit(1), 200);
}

main().catch((err) => {
  process.stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  exitAfterPinoFlush();
});
