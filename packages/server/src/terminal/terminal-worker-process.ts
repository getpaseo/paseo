import { createTerminalReplayController } from "./terminal-replay.js";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, existsSync, openSync, rmSync, writeSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { currentBootId } from "../server/pid-lock.js";
import { PRIVATE_FILE_MODE } from "../server/private-files.js";
import { createTerminalManager } from "./terminal-manager.js";
import { TerminalOutputCoalescer } from "./terminal-output-coalescer.js";
import type { TerminalExitInfo, LocalTerminalSession } from "./terminal.js";
import { attachFramedSocket, type FramedSocket } from "./terminal-worker-frames.js";
import { createTerminalWorkerProcessInspector } from "./terminal-worker-processes.js";
import {
  TERMINAL_WORKER_MARKER_ARG,
  terminalWorkerLogPath,
  terminalWorkerRecordPath,
  writeTerminalWorkerRecord,
  type TerminalWorkerRecord,
} from "./terminal-worker-record.js";
import { createTerminalWorkerRecordPublisher } from "./terminal-worker-record-publisher.js";
import { listenOnTerminalWorkerSocket } from "./terminal-worker-socket-path.js";
import {
  TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV,
  TERMINAL_WORKER_PROTOCOL_VERSION,
  type TerminalWorkerHello,
  type TerminalWorkerHelloAck,
  type TerminalWorkerListResult,
  type TerminalWorkerRequest,
  type TerminalWorkerToParentMessage,
  type WorkerListedTerminal,
  type WorkerTerminalInfo,
} from "./terminal-worker-protocol.js";

// The terminal worker owns every PTY. It runs detached from the daemon (re-parented by the
// launcher below) so a daemon restart, crash or forced kill of the daemon's process tree does
// not take the terminals down, and it talks to whichever daemon controls it over an
// owner-only socket authenticated by the secret in its record.
//
// `--launch` runs the launcher: it starts the real worker detached, waits for it to listen,
// prints `{ pid, socketPath }` and exits, which leaves the worker parented to init.

const LAUNCH_ARG = "--launch";
const READY_TIMEOUT_MS = 15_000;
const HELLO_TIMEOUT_MS = 5_000;
// A freshly launched worker waits this long for its first controller before giving up.
const FIRST_CONTROLLER_TIMEOUT_MS = 30_000;
// While nobody controls it, the worker checks that its record still exists. A deleted record
// (a removed $PASEO_HOME) means no daemon can ever find these terminals again.
const ORPHAN_CHECK_INTERVAL_MS = 10_000;
const READY_FD = 3;

interface WorkerArgs {
  recordId: string;
  paseoHome: string;
  paseoVersion: string;
  // The copy under terminal-worker/ this worker runs from; absent when it runs from source.
  runtime: string | null;
}

function readArg(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  const value = index === -1 ? undefined : argv[index + 1];
  if (!value) {
    throw new Error(`Terminal worker requires ${name}`);
  }
  return value;
}

function parseWorkerArgs(argv: string[], recordIdArg: string): WorkerArgs {
  return {
    recordId: readArg(argv, recordIdArg),
    paseoHome: readArg(argv, "--paseo-home"),
    paseoVersion: readArg(argv, "--paseo-version"),
    runtime: argv.includes("--runtime") ? readArg(argv, "--runtime") : null,
  };
}

// The protocol version this worker reports in its record and hello. Tests override it to stand
// up older and newer workers from one build.
function reportedProtocolVersion(): number {
  const override = process.env[TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV];
  if (override === undefined || override === "") return TERMINAL_WORKER_PROTOCOL_VERSION;
  const parsed = Number(override);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${TERMINAL_WORKER_PROTOCOL_OVERRIDE_ENV} is not an integer: ${override}`);
  }
  return parsed;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// ---------------------------------------------------------------------------------------------
// Launcher
// ---------------------------------------------------------------------------------------------

function runLauncher(argv: string[]): void {
  const args = parseWorkerArgs(argv, "--record-id");
  const logFd = openSync(terminalWorkerLogPath(args.paseoHome), "a", PRIVATE_FILE_MODE);
  const child = spawn(
    process.execPath,
    [
      ...process.execArgv,
      fileURLToPath(import.meta.url),
      TERMINAL_WORKER_MARKER_ARG,
      args.recordId,
      "--paseo-home",
      args.paseoHome,
      "--paseo-version",
      args.paseoVersion,
      ...(args.runtime ? ["--runtime", args.runtime] : []),
    ],
    {
      detached: true,
      stdio: ["ignore", "ignore", logFd, "pipe"],
      env: process.env,
      windowsHide: true,
    },
  );
  closeSync(logFd);

  let settled = false;
  let buffered = "";
  const finish = (code: number, output: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (code !== 0 && child.exitCode === null && child.pid) {
      // A worker that never reported ready must not be left behind.
      try {
        process.kill(child.pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    }
    child.unref();
    (child.stdio[READY_FD] as NodeJS.ReadableStream & { destroy(): void }).destroy();
    // Exit from the write callback: a pipe write can still be pending when process.exit runs.
    (code === 0 ? process.stdout : process.stderr).write(output, () => process.exit(code));
  };
  const timer = setTimeout(() => {
    finish(1, `Terminal worker did not report ready within ${READY_TIMEOUT_MS}ms\n`);
  }, READY_TIMEOUT_MS);

  const readyStream = child.stdio[READY_FD] as NodeJS.ReadableStream;
  readyStream.setEncoding("utf8");
  readyStream.on("data", (chunk: string) => {
    buffered += chunk;
    const newline = buffered.indexOf("\n");
    if (newline === -1) return;
    const line = buffered.slice(0, newline);
    if (line.startsWith("ready ")) {
      finish(0, `${JSON.stringify({ pid: child.pid, socketPath: line.slice("ready ".length) })}\n`);
      return;
    }
    finish(1, `${line.startsWith("error ") ? line.slice("error ".length) : line}\n`);
  });
  child.once("error", (error) => finish(1, `Cannot start terminal worker: ${error.message}\n`));
  child.once("exit", (code, signal) => {
    finish(1, `Terminal worker exited before it was ready (${signal ?? `code ${code}`})\n`);
  });
}

// ---------------------------------------------------------------------------------------------
// Worker
// ---------------------------------------------------------------------------------------------

type TerminalCreateRequest = Extract<TerminalWorkerRequest, { type: "createTerminal" }>;

function runWorker(argv: string[]): void {
  const args = parseWorkerArgs(argv, TERMINAL_WORKER_MARKER_ARG);
  const protocolVersion = reportedProtocolVersion();
  const manager = createTerminalManager();
  const inspector = createTerminalWorkerProcessInspector();
  const sessionsById = new Map<string, LocalTerminalSession>();
  const retainedTerminalIds = new Set<string>();
  const unsubscribeByTerminalId = new Map<string, Array<() => void>>();
  const outputCoalescerByTerminalId = new Map<string, TerminalOutputCoalescer>();
  // A terminal is published (terminalCreated) only once its program is recorded. An exit that
  // arrives before then is held here and sent after the creation, so the controller never
  // receives an exit for a terminal it does not know yet.
  const exitsHeldDuringCreation = new Map<string, TerminalExitInfo | null>();
  const secret = randomBytes(32).toString("base64url");
  let record: TerminalWorkerRecord | null = null;
  let server: Server | null = null;
  let controller: FramedSocket | null = null;
  let everControlled = false;
  let exiting = false;

  interface InFlightTerminalCreateRequest {
    requestId: string;
    errorReported: boolean;
  }

  let inFlightTerminalCreateRequest: InFlightTerminalCreateRequest | null = null;

  // The conpty failure signal is process-scoped, not request-scoped. Serializing
  // creates keeps an async spawn failure attributable to exactly one request.
  let createTerminalQueue: Promise<void> = Promise.resolve();

  // node-pty completes its Windows conpty spawn asynchronously on a separate
  // conout worker thread. When that spawn fails (bad cwd, missing command, etc.)
  // it throws an exception there that cannot be caught at the call site and would
  // otherwise crash this worker process and sever every existing terminal.
  process.on("uncaughtException", (error) => {
    console.error("Terminal worker uncaught exception (kept alive):", error);
    reportInFlightTerminalCreateFailure(error);
  });

  const replayController = createTerminalReplayController({
    getSession: (id) => sessionsById.get(id),
    flushOutput: (id) => outputCoalescerByTerminalId.get(id)?.flush(),
  });
  function sendToController(message: TerminalWorkerToParentMessage): void {
    replayController.send(message);
  }

  const recordPublisher = createTerminalWorkerRecordPublisher((state) => {
    writeTerminalWorkerRecord(args.paseoHome, state);
  });

  async function persistRecord(): Promise<void> {
    if (!record || exiting) return;
    record = {
      ...record,
      terminals: record.terminals.filter((entry) => sessionsById.has(entry.id)),
    };
    await recordPublisher.publish(record);
  }

  async function removeTerminalProgramRecord(terminalId: string): Promise<void> {
    if (!record || exiting) return;
    record = {
      ...record,
      terminals: record.terminals.filter((entry) => entry.id !== terminalId),
    };
    await recordPublisher.publish(record);
  }

  function removeOwnFiles(): void {
    rmSync(terminalWorkerRecordPath(args.paseoHome, process.pid), { force: true });
    if (record && process.platform !== "win32") {
      rmSync(record.socketPath, { force: true });
    }
  }

  function exitWorker(code: number): void {
    if (exiting) return;
    exiting = true;
    recordPublisher.stop();
    removeOwnFiles();
    server?.close();
    process.exit(code);
  }

  async function killEveryTerminalAndExit(): Promise<void> {
    const sessions = Array.from(sessionsById.values());
    await Promise.all(
      sessions.map((session) =>
        session.killAndWait().catch((error: unknown) => {
          console.error(`Terminal worker could not kill terminal ${session.id}:`, error);
        }),
      ),
    );
    exitWorker(0);
  }

  function exitIfIdle(): void {
    if (!controller && everControlled && sessionsById.size === 0) {
      exitWorker(0);
    }
  }

  function terminalMetadata(session: LocalTerminalSession) {
    const defaultColors = session.getDefaultColors?.();
    return {
      ...session.getSize(),
      createdAt: session.createdAt,
      hasOutput: session.hasOutput(),
      title: session.getTitle(),
      workspaceLaunch: session.workspaceLaunch,
      workspacePortBlock: session.workspacePortBlock,
      workspaceServicePort: session.workspaceServicePort,
      workspaceScriptName: session.workspaceScriptName,
      ...(defaultColors ? { defaultColors } : {}),
    };
  }

  function toTerminalInfo(session: LocalTerminalSession): WorkerTerminalInfo {
    return {
      id: session.id,
      name: session.name,
      cwd: session.cwd,
      workspaceId: session.workspaceId,
      ...(session.getTitle() ? { title: session.getTitle() } : {}),
      activity: session.getActivity(),
      ...(retainedTerminalIds.has(session.id) ? { retainOnExit: true } : {}),
    };
  }

  function terminalWorkerErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "Terminal worker request failed";
  }

  function reportInFlightTerminalCreateFailure(error: unknown): void {
    if (!inFlightTerminalCreateRequest || inFlightTerminalCreateRequest.errorReported) {
      return;
    }
    inFlightTerminalCreateRequest.errorReported = true;
    sendToController({
      type: "response",
      requestId: inFlightTerminalCreateRequest.requestId,
      ok: false,
      error: terminalWorkerErrorMessage(error),
    });
  }

  function clearTerminalSubscriptions(terminalId: string): void {
    const subscriptions = unsubscribeByTerminalId.get(terminalId);
    if (subscriptions) {
      for (const unsubscribe of subscriptions) {
        try {
          unsubscribe();
        } catch {
          // no-op
        }
      }
    }
    unsubscribeByTerminalId.delete(terminalId);
    const coalescer = outputCoalescerByTerminalId.get(terminalId);
    if (coalescer) {
      coalescer.dispose();
      outputCoalescerByTerminalId.delete(terminalId);
    }
  }

  function watchTerminal(session: LocalTerminalSession): void {
    clearTerminalSubscriptions(session.id);

    // Coalesce pty output chunks into a single frame per ~5ms window so a burst of small
    // chunks no longer costs one socket write each. The batch carries the LAST chunk's
    // revision (the highest) so downstream snapshot replay dedup stays correct.
    let pendingOutputRevision: number | undefined;
    const outputCoalescer = new TerminalOutputCoalescer({
      timers: { setTimeout, clearTimeout },
      onFlush: ({ payload }) => {
        const revision = pendingOutputRevision;
        pendingOutputRevision = undefined;
        sendToController({
          type: "terminalMessage",
          terminalId: session.id,
          message: { type: "output", data: payload.toString("utf8"), revision },
          replayPreamble: session.getReplayPreamble(),
        });
      },
    });
    outputCoalescerByTerminalId.set(session.id, outputCoalescer);

    const unsubscribeMessage = session.subscribe((message) => {
      if (message.type === "output") {
        pendingOutputRevision = message.revision;
        outputCoalescer.handle(message.data);
        return;
      }
      // Non-output messages (snapshotReady/titleChange) must not jump
      // ahead of buffered output: flush the coalescer first, then forward.
      outputCoalescer.flush();
      sendToController({
        type: "terminalMessage",
        terminalId: session.id,
        message,
        replayPreamble: session.getReplayPreamble(),
      });
    });
    const unsubscribeExit = session.onExit((info) => {
      outputCoalescer.flush();
      clearTerminalSubscriptions(session.id);
      if (!retainedTerminalIds.has(session.id)) {
        sessionsById.delete(session.id);
      }
      void removeTerminalProgramRecord(session.id).catch((error) => {
        if (!exiting) console.error("Cannot publish terminal exit:", error);
      });
      if (exitsHeldDuringCreation.has(session.id)) {
        exitsHeldDuringCreation.set(session.id, info);
        return;
      }
      sendToController({
        type: "terminalExit",
        terminalId: session.id,
        info,
      });
      exitIfIdle();
    });
    const unsubscribeTitle = session.onTitleChange((title) => {
      outputCoalescer.flush();
      sendToController({
        type: "terminalTitleChange",
        terminalId: session.id,
        title,
      });
    });
    const unsubscribeCommandFinished = session.onCommandFinished((info) => {
      outputCoalescer.flush();
      sendToController({
        type: "terminalCommandFinished",
        terminalId: session.id,
        info,
      });
    });
    const unsubscribeActivity = session.onActivityChange((transition) => {
      sendToController({
        type: "terminalActivityChange",
        terminalId: session.id,
        activity: transition.activity,
        previous: transition.previous,
      });
    });

    unsubscribeByTerminalId.set(session.id, [
      unsubscribeMessage,
      unsubscribeExit,
      unsubscribeTitle,
      unsubscribeCommandFinished,
      unsubscribeActivity,
    ]);
  }

  // A terminal enters the record with its program's birth time, so cleanup can tell the
  // program from a later process that reuses its pid. A program that already exited needs no
  // entry. One whose birth time cannot be read is recorded without it: it still runs, and
  // cleanup never signals it.
  async function recordTerminalProgram(session: LocalTerminalSession): Promise<void> {
    if (session.getExitInfo()) return;
    // The manager drops a session as soon as its program exits, so only a live one has a pid.
    const pid = manager.getTerminalProcessId(session.id);
    if (pid === null) {
      throw new Error(`Terminal ${session.id} has no program pid`);
    }
    const inspection = inspector.reportsBirthTimes ? await inspector.inspect(pid) : null;
    if (inspection?.status === "not-found" || session.getExitInfo()) {
      return;
    }
    const startedAt = inspection?.status === "alive" ? inspection.snapshot.startedAt : null;
    if (inspector.reportsBirthTimes && !startedAt) {
      const reason =
        inspection?.status === "error" ? errorMessage(inspection.error) : "no birth time reported";
      console.error(
        `Terminal worker cannot read the birth time of terminal program ${pid}; cleanup will never signal it: ${reason}`,
      );
    }
    if (!record) {
      throw new Error("Terminal worker record is not written yet");
    }
    record = {
      ...record,
      terminals: [
        ...record.terminals.filter((entry) => entry.id !== session.id),
        { id: session.id, pid, startedAt },
      ],
    };
    await persistRecord();
  }

  function enqueueCreateTerminalRequest(message: TerminalCreateRequest): Promise<void> {
    const nextRequest = createTerminalQueue.then(() => handleCreateTerminalRequest(message));
    createTerminalQueue = nextRequest.catch(() => {});
    return nextRequest;
  }

  async function handleCreateTerminalRequest(message: TerminalCreateRequest): Promise<void> {
    const request: InFlightTerminalCreateRequest = {
      requestId: message.requestId,
      errorReported: false,
    };
    inFlightTerminalCreateRequest = request;
    try {
      const { workspaceId } = message.options;
      if (!workspaceId) {
        throw new Error("workspaceId is required");
      }
      const session = await manager.createTerminal({ ...message.options, workspaceId });
      if (request.errorReported) {
        manager.killTerminal(session.id);
        return;
      }
      sessionsById.set(session.id, session);
      if (message.options.retainOnExit === true) {
        retainedTerminalIds.add(session.id);
      }
      exitsHeldDuringCreation.set(session.id, null);
      watchTerminal(session);
      try {
        await recordTerminalProgram(session);
      } catch (error) {
        exitsHeldDuringCreation.delete(session.id);
        clearTerminalSubscriptions(session.id);
        sessionsById.delete(session.id);
        retainedTerminalIds.delete(session.id);
        await manager.killTerminalAndWait(session.id).catch(() => undefined);
        throw error;
      }
      const state = terminalMetadata(session);
      sendToController({
        type: "terminalCreated",
        terminal: toTerminalInfo(session),
        state,
      });
      // Startup output/readiness may have arrived while recording the program,
      // before the daemon knew this terminal. Publish its current modes after creation.
      sendToController({
        type: "terminalMessage",
        terminalId: session.id,
        message: { type: "snapshotReady" },
        replayPreamble: session.getReplayPreamble(),
      });
      sendToController({
        type: "response",
        requestId: message.requestId,
        ok: true,
        result: {
          terminal: toTerminalInfo(session),
          state,
        },
      });
      const heldExit = exitsHeldDuringCreation.get(session.id);
      exitsHeldDuringCreation.delete(session.id);
      if (heldExit) {
        sendToController({ type: "terminalExit", terminalId: session.id, info: heldExit });
        exitIfIdle();
      }
    } catch (error) {
      reportInFlightTerminalCreateFailure(error);
    } finally {
      if (inFlightTerminalCreateRequest === request) {
        inFlightTerminalCreateRequest = null;
      }
    }
  }

  function listTerminals(): TerminalWorkerListResult {
    return Array.from(sessionsById.values()).map((session) => {
      // Buffered output is already in the headless state; flushing first keeps a later
      // batch from carrying bytes the snapshot already shows.
      outputCoalescerByTerminalId.get(session.id)?.flush();
      const exitInfo = session.getExitInfo();
      const listed: WorkerListedTerminal = {
        terminal: toTerminalInfo(session),
        state: terminalMetadata(session),
        activityToken: manager.getTerminalActivityToken(session.id),
        replayPreamble: session.getReplayPreamble(),
      };
      if (exitInfo) listed.exitInfo = exitInfo;
      return listed;
    });
  }

  function handleKillTerminalRequest(
    message: Extract<TerminalWorkerRequest, { type: "killTerminal" }>,
  ): void {
    const session = sessionsById.get(message.terminalId);
    const exitInfo = session?.getExitInfo() ?? null;
    retainedTerminalIds.delete(message.terminalId);
    manager.killTerminal(message.terminalId);
    if (exitInfo) {
      clearTerminalSubscriptions(message.terminalId);
      sessionsById.delete(message.terminalId);
      void removeTerminalProgramRecord(message.terminalId).catch((error) => {
        if (!exiting) console.error("Cannot publish terminal dismissal:", error);
      });
      sendToController({
        type: "terminalExit",
        terminalId: message.terminalId,
        info: exitInfo,
      });
      exitIfIdle();
    }
    // Removal is owned by session.onExit -> terminalExit; the parent mirror
    // clears contribution and emits terminalsChanged from that single path.
    sendToController({ type: "response", requestId: message.requestId, ok: true });
  }

  async function handleKillTerminalAndWaitRequest(
    message: Extract<TerminalWorkerRequest, { type: "killTerminalAndWait" }>,
  ): Promise<void> {
    // A lost creation reply can be followed by cancellation while creation is
    // still queued. A close acknowledgement must also cover that terminal.
    await createTerminalQueue;
    const preserveSession =
      message.options?.preserveSession === true && retainedTerminalIds.has(message.terminalId);
    if (preserveSession) {
      const session = sessionsById.get(message.terminalId);
      if (session) {
        await session.killAndWait({
          ...(message.options?.gracefulTimeoutMs === undefined
            ? {}
            : { gracefulTimeoutMs: message.options.gracefulTimeoutMs }),
          ...(message.options?.forceTimeoutMs === undefined
            ? {}
            : { forceTimeoutMs: message.options.forceTimeoutMs }),
        });
      }
    } else {
      const exitInfo = sessionsById.get(message.terminalId)?.getExitInfo() ?? null;
      retainedTerminalIds.delete(message.terminalId);
      await manager.killTerminalAndWait(message.terminalId, message.options);
      clearTerminalSubscriptions(message.terminalId);
      sessionsById.delete(message.terminalId);
      await removeTerminalProgramRecord(message.terminalId);
      if (exitInfo) {
        sendToController({
          type: "terminalExit",
          terminalId: message.terminalId,
          info: exitInfo,
        });
      }
    }
    exitIfIdle();
    sendToController({ type: "response", requestId: message.requestId, ok: true });
  }

  async function handleRequest(message: TerminalWorkerRequest): Promise<void> {
    switch (message.type) {
      case "createTerminal": {
        await enqueueCreateTerminalRequest(message);
        return;
      }

      case "registerCwdEnv": {
        manager.registerCwdEnv({ cwd: message.cwd, env: message.env });
        sendToController({ type: "response", requestId: message.requestId, ok: true });
        return;
      }

      case "setActivity": {
        await manager.setTerminalActivity(message.terminalId, message.state);
        sendToController({ type: "response", requestId: message.requestId, ok: true });
        return;
      }

      case "setTitle": {
        const renamed = await manager.setTerminalTitle(message.terminalId, message.title);
        sendToController({
          type: "response",
          requestId: message.requestId,
          ok: true,
          result: renamed,
        });
        return;
      }

      case "clearAttention": {
        await manager.clearTerminalAttention(message.terminalId);
        sendToController({ type: "response", requestId: message.requestId, ok: true });
        return;
      }

      case "killTerminal": {
        handleKillTerminalRequest(message);
        return;
      }

      case "killTerminalAndWait": {
        await handleKillTerminalAndWaitRequest(message);
        return;
      }

      case "replayTerminal": {
        await replayController.replay(message);
        return;
      }

      case "captureTerminal": {
        const session = manager.getTerminal(message.terminalId);
        const result = session
          ? session.captureLines({
              start: message.start,
              end: message.end,
              stripAnsi: message.stripAnsi,
            })
          : { lines: [], totalLines: 0 };
        sendToController({
          type: "response",
          requestId: message.requestId,
          ok: true,
          result,
        });
        return;
      }

      case "listTerminals": {
        // Recovery must include creations accepted before the disconnect.
        await createTerminalQueue;
        sendToController({
          type: "response",
          requestId: message.requestId,
          ok: true,
          result: listTerminals(),
        });
        return;
      }

      case "shutdown": {
        const sessions = Array.from(sessionsById.values());
        retainedTerminalIds.clear();
        await Promise.all(sessions.map((session) => session.killAndWait().catch(() => undefined)));
        // Exit once the response frame is flushed, so the requester sees the confirmation.
        const requester = controller;
        if (!requester) {
          exitWorker(0);
          return;
        }
        requester.send({ type: "response", requestId: message.requestId, ok: true }, () =>
          exitWorker(0),
        );
        return;
      }

      case "send": {
        const session = manager.getTerminal(message.terminalId);
        session?.send(message.message);
        sendToController({ type: "response", requestId: message.requestId, ok: true });
        return;
      }
    }
  }

  function isHello(message: unknown): message is TerminalWorkerHello {
    return (
      typeof message === "object" &&
      message !== null &&
      (message as { type?: unknown }).type === "hello" &&
      typeof (message as { secret?: unknown }).secret === "string"
    );
  }

  function secretMatches(candidate: string): boolean {
    const expected = Buffer.from(secret, "utf8");
    const actual = Buffer.from(candidate, "utf8");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  }

  function handleConnection(socket: Socket): void {
    let authenticated = false;
    socket.on("error", () => {
      // `close` follows; a broken controller socket only means no controller.
    });
    const helloTimer = setTimeout(() => socket.destroy(), HELLO_TIMEOUT_MS);
    const framed = attachFramedSocket(socket, (message) => {
      if (!authenticated) {
        clearTimeout(helloTimer);
        if (!isHello(message) || !secretMatches(message.secret)) {
          socket.destroy();
          return;
        }
        authenticated = true;
        // One controller at a time: a new authenticated connection replaces the old one.
        controller = framed;
        replayController.setConnection(framed);
        everControlled = true;
        const ack: TerminalWorkerHelloAck = {
          type: "helloAck",
          pid: process.pid,
          protocolVersion,
        };
        framed.send(ack);
        return;
      }
      if (framed !== controller) {
        return;
      }
      const request = message as TerminalWorkerRequest;
      void handleRequest(request).catch((error: unknown) => {
        sendToController({
          type: "response",
          requestId: request.requestId,
          ok: false,
          error: terminalWorkerErrorMessage(error),
        });
      });
    });
    socket.once("close", () => {
      clearTimeout(helloTimer);
      if (controller === framed) {
        controller = null;
        replayController.setConnection(null);
        exitIfIdle();
      }
    });
  }

  function reportReady(line: string): void {
    try {
      writeSync(READY_FD, `${line}\n`);
      closeSync(READY_FD);
    } catch {
      // Started without a launcher pipe (tests that spawn the worker directly).
    }
  }

  async function start(): Promise<void> {
    const { socketPath, listener } = await listenOnTerminalWorkerSocket({
      paseoHome: args.paseoHome,
      workerPid: process.pid,
      recordId: args.recordId,
      listen: (candidatePath) => {
        if (process.platform !== "win32") {
          rmSync(candidatePath, { force: true });
        }
        const listening = createServer(handleConnection);
        return new Promise<Server>((resolve, reject) => {
          listening.once("error", reject);
          listening.listen(candidatePath, () => {
            listening.off("error", reject);
            resolve(listening);
          });
        });
      },
    });
    server = listener;
    if (process.platform !== "win32") {
      chmodSync(socketPath, PRIVATE_FILE_MODE);
    }

    record = {
      recordId: args.recordId,
      pid: process.pid,
      bootId: currentBootId(),
      createdAt: new Date().toISOString(),
      protocolVersion,
      paseoVersion: args.paseoVersion,
      socketPath,
      secret,
      runtime: args.runtime,
      terminals: [],
    };
    writeTerminalWorkerRecord(args.paseoHome, record);
    reportReady(`ready ${socketPath}`);

    setTimeout(() => {
      if (!everControlled && sessionsById.size === 0) exitWorker(0);
    }, FIRST_CONTROLLER_TIMEOUT_MS).unref();
    setInterval(() => {
      if (!controller && !existsSync(terminalWorkerRecordPath(args.paseoHome, process.pid))) {
        void killEveryTerminalAndExit();
      }
    }, ORPHAN_CHECK_INTERVAL_MS);
  }

  process.on("SIGTERM", () => {
    void killEveryTerminalAndExit();
  });

  start().catch((error: unknown) => {
    const message = errorMessage(error).replace(/\n/g, " | ");
    console.error(`Terminal worker failed to start: ${errorMessage(error)}`);
    reportReady(`error ${message}`);
    exitWorker(1);
  });
}

if (process.argv.includes(LAUNCH_ARG)) {
  runLauncher(process.argv.slice(2));
} else {
  runWorker(process.argv.slice(2));
}
