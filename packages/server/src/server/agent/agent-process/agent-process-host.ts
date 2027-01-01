import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import type { Logger } from "pino";
import { readProcessBirth, type ProcessIdentity } from "../../../utils/process-birth.js";
import { spawnProcess, type SpawnProcessOptions } from "../../../utils/spawn.js";
import type { AgentProvider, AgentStreamEvent } from "../agent-sdk-types.js";
import { InputFifo } from "./internal/input-fifo.js";
import { OutputFileStream, type OutputFileStreamOptions } from "./internal/output-file-stream.js";
import {
  closeAll,
  ProcessFiles,
  type ProcessNotes,
  type ProcessRecord,
} from "./internal/process-files.js";
import { SurvivingChildProcess } from "./internal/surviving-child-process.js";
import type { InterruptedProcess } from "./leftover-processes.js";
import {
  resumeSurvivingCommands,
  runSurvivingCommand,
  type RunCommandInput,
  type SurvivingCommand,
} from "./surviving-command.js";

/** Added to every JSON object the process prints: the output offset just after it. */
export const OUTPUT_OFFSET_KEY = "_paseoOffset";
/** The `type` of the one line Paseo adds after the output an earlier daemon had recorded. */
export const REPLAY_END_TYPE = "paseo_replay_end";
const REPLAY_END_LINE = Buffer.from(`${JSON.stringify({ type: REPLAY_END_TYPE })}\n`);

/**
 * How one provider's process asks and is answered over its streams. A request that was answered
 * before the daemon ended is not shown again; one that was not still needs its answer.
 */
export interface AgentProcessProtocol {
  /** The id of the request a line printed by the process asks Paseo to answer. */
  askedRequest(line: string): string | null;
  /** The id of the request a line written to the process answers. */
  answeredRequest(line: string): string | null;
}

export interface OpenAgentProcessInput {
  command: string;
  args: string[];
  options: Omit<SpawnProcessOptions, "stdio" | "detached">;
  protocol: AgentProcessProtocol;
}

/** A process whose streams are ready. `open` may be called once and does not wait. */
export interface PreparedAgentProcess {
  /** Takes over the interrupted process, ignoring `command`, or starts a new one. */
  open(input: OpenAgentProcessInput): ChildProcess;
}

/** What an earlier daemon was doing with a process that is still running. */
export interface InterruptedAgentProcess {
  /** The turn the process is working on, or null when none was under way. */
  turnId: string | null;
  /** Output at offsets up to this one precedes that turn. */
  turnFrom: number;
  notes: Readonly<ProcessNotes>;
}

export interface HandledOutput {
  /** The turn under way, or null between turns. */
  turnId: string | null;
  /** Nothing is under way, not even in the background, so the process could be stopped. */
  settled: boolean;
}

export interface AgentProcessHostOptions {
  agentId: string;
  provider: AgentProvider;
  directory: string;
  logger: Logger;
  interrupted: InterruptedProcess | null;
  /** Ends an interrupted process nobody took over. */
  abandon: (process: InterruptedProcess) => Promise<void>;
  mcpToken: () => string | null;
}

interface FollowOptions {
  files: ProcessFiles;
  handles: { input: FileHandle; output: FileHandle; errors: FileHandle };
  input: OpenAgentProcessInput;
  output: Omit<OutputFileStreamOptions, "handle" | "path">;
  errorsStart: number;
}

/**
 * Runs one agent's provider process so that it survives this daemon. An agent that works in a
 * server instead calls `join`, and its adapter reaches that server by its own means.
 */
export class AgentProcessHost {
  private interruptedProcess: InterruptedProcess | null;
  private current: ProcessFiles | null = null;
  /** Counts turns begun, so output from before one began cannot settle it. */
  private turnCount = 0;
  /** The last offset passed to `handled` for the current process. */
  private handledTo = 0;

  constructor(private readonly options: AgentProcessHostOptions) {
    this.interruptedProcess = options.interrupted;
  }

  /** Set until a prepared process takes it over. */
  get interrupted(): InterruptedAgentProcess | null {
    const files = this.interruptedProcess?.files;
    return files ? { ...files.state, notes: files.notes } : null;
  }

  /**
   * Readies the interrupted process, or a new one. A process that is taken over first repeats
   * the output that rebuilds the adapter's state, then a line of `REPLAY_END_TYPE`, then the
   * output no daemon has recorded.
   */
  prepare(): Promise<PreparedAgentProcess> {
    return this.interruptedProcess
      ? this.prepareTakeover(this.interruptedProcess)
      : this.prepareLaunch();
  }

  /**
   * Records that the agent works in `server`, taking over what an earlier daemon recorded for it.
   * Null names a server Paseo did not start.
   */
  async join(server: ProcessIdentity | null, notes: ProcessNotes): Promise<void> {
    const interrupted = this.interruptedProcess;
    this.interruptedProcess = null;
    if (interrupted) {
      this.current = interrupted.files;
      this.note(notes);
      this.reportTakeover(interrupted);
      return;
    }
    const files = this.createFiles();
    try {
      await files.createWithoutStreams();
    } catch (error) {
      this.reportUnavailable(error);
      return;
    }
    files.saveNotes(notes);
    files.saveRecord(this.describe(server, true));
    this.current = files;
  }

  /** The agent no longer works in the server it joined. */
  async leave(): Promise<void> {
    const files = this.current;
    this.current = null;
    await files?.remove();
  }

  /** Ends the interrupted process unless it was taken over. */
  async discardInterrupted(): Promise<void> {
    const interrupted = this.interruptedProcess;
    this.interruptedProcess = null;
    if (interrupted) await this.options.abandon(interrupted);
  }

  /** Call before the prompt that begins a turn is written to the process. */
  beginTurn(turnId: string): void {
    this.turnCount += 1;
    this.current?.holdState({ turnId, turnFrom: this.handledTo, settled: false });
  }

  /** Runs a command the agent asked for. Null when the agent's process does not survive either. */
  async runCommand(input: RunCommandInput): Promise<SurvivingCommand | null> {
    return this.current ? runSurvivingCommand(this.current.commandsPath, input) : null;
  }

  /** The commands an earlier daemon ran for the interrupted process and never released. */
  async interruptedCommands(): Promise<SurvivingCommand[]> {
    const files = this.interruptedProcess?.files;
    return files ? resumeSurvivingCommands(files.commandsPath) : [];
  }

  /** Resolves once everything passed to this host so far is on disk. */
  async saved(): Promise<void> {
    await this.current?.saved();
  }

  /** Saves what the adapter needs to take the process over, until the process ends. */
  note(notes: ProcessNotes): void {
    this.current?.saveNotes(notes);
  }

  /**
   * The event to emit once everything the process printed before `offset` has been handled. The
   * daemon saves the position only after it saved the events emitted before it.
   */
  handled(offset: number, { turnId, settled }: HandledOutput): AgentStreamEvent {
    const files = this.current;
    const { turnCount } = this;
    this.handledTo = offset;
    return {
      type: "process_output_handled",
      provider: this.options.provider,
      save: () => {
        if (!files) return;
        if (this.turnCount !== turnCount) {
          files.saveState({ position: offset });
          return;
        }
        files.saveState({
          position: offset,
          turnId,
          settled,
          ...(settled ? { replayFrom: offset } : {}),
        });
        if (settled) files.releaseReplayed();
      },
    };
  }

  /** As `handled`, for an agent that joined a server: `notes` say what it has emitted. */
  reached(notes: ProcessNotes, { turnId, settled }: HandledOutput): AgentStreamEvent {
    const files = this.current;
    const { turnCount } = this;
    return {
      type: "process_output_handled",
      provider: this.options.provider,
      save: () => {
        if (!files) return;
        files.saveNotes(notes);
        if (this.turnCount === turnCount) files.saveState({ turnId, settled });
      },
    };
  }

  private createFiles(): ProcessFiles {
    return new ProcessFiles(path.join(this.options.directory, randomUUID()), (error) =>
      this.options.logger.warn(
        { err: error, agentId: this.options.agentId },
        "Could not save the state of an agent process",
      ),
    );
  }

  private describe(process: ProcessIdentity | null, shared: boolean): ProcessRecord {
    return {
      version: 1,
      agentId: this.options.agentId,
      provider: this.options.provider,
      process,
      shared,
      openedAt: Date.now(),
      mcpToken: this.options.mcpToken(),
    };
  }

  private reportUnavailable(error: unknown): void {
    this.options.logger.warn(
      { err: error, agentId: this.options.agentId },
      "Agent process will not survive a daemon crash; its files could not be created",
    );
  }

  private reportTakeover({ files, record }: InterruptedProcess): void {
    this.options.logger.info(
      { agentId: this.options.agentId, pid: record.process?.pid, turnId: files.state.turnId },
      "Took over the agent process an earlier daemon left running",
    );
  }

  private async prepareLaunch(): Promise<PreparedAgentProcess> {
    const files = this.createFiles();
    let own: FileHandle[];
    let handles: FollowOptions["handles"];
    try {
      await files.create();
      own = await files.openForProcess();
      handles = await files.openForDaemon();
    } catch (error) {
      this.reportUnavailable(error);
      await files.remove();
      return {
        open: ({ command, args, options }) =>
          spawnProcess(command, args, { ...options, stdio: ["pipe", "pipe", "pipe"] }),
      };
    }
    return {
      open: (input) => {
        try {
          const child = spawnProcess(input.command, input.args, {
            ...input.options,
            stdio: own.map((handle) => handle.fd),
            // Its own session, so a signal to the daemon's process group does not reach it.
            detached: true,
          });
          const surviving = this.follow({
            files,
            handles,
            input,
            output: { start: 0, renderLine: tagOffset },
            errorsStart: 0,
          });
          surviving.adopt(child);
          if (child.pid !== undefined) void this.recordProcess(files, child.pid);
          return surviving.asChildProcess();
        } finally {
          void closeAll(own);
        }
      },
    };
  }

  private async recordProcess(files: ProcessFiles, pid: number): Promise<void> {
    const birth = await readProcessBirth(pid);
    if (birth !== null) files.saveRecord(this.describe({ pid, birth }, false));
  }

  private async prepareTakeover(interrupted: InterruptedProcess): Promise<PreparedAgentProcess> {
    const { files, record } = interrupted;
    if (!record.process || record.shared) throw new Error("The agent worked in a shared server");
    const identity = record.process;
    const [answered, errorsStart] = await Promise.all([files.answered(), files.errorsSize()]);
    const handles = await files.openForDaemon();
    return {
      open: (input) => {
        this.interruptedProcess = null;
        const surviving = this.follow({
          files,
          handles,
          input,
          output: {
            start: files.state.replayFrom,
            boundary: { offset: files.state.position, line: REPLAY_END_LINE },
            renderLine: (line, end) => {
              const asked = input.protocol.askedRequest(line.toString("utf8"));
              return asked !== null && answered.has(asked) ? null : tagOffset(line, end);
            },
          },
          errorsStart,
        });
        surviving.attach(identity);
        this.reportTakeover(interrupted);
        return surviving.asChildProcess();
      },
    };
  }

  private follow(options: FollowOptions): SurvivingChildProcess {
    const { files, handles, input } = options;
    const surviving = new SurvivingChildProcess({
      command: input.command,
      args: input.args,
      signal: input.options.signal,
      stdin: new InputFifo({
        handle: handles.input,
        files,
        onWritten: (chunk) => {
          for (const line of chunk.toString("utf8").split("\n")) {
            const answered = line ? input.protocol.answeredRequest(line) : null;
            if (answered !== null) files.saveAnswered(answered);
          }
        },
        onEnd: () => {
          surviving.kill("SIGTERM");
        },
      }),
      stdout: new OutputFileStream({
        handle: handles.output,
        path: files.outputPath,
        ...options.output,
      }),
      stderr: new OutputFileStream({
        handle: handles.errors,
        path: files.errorsPath,
        start: options.errorsStart,
      }),
      onKill: () => files.retire(),
      onClosed: () => {
        void files.remove();
        if (this.current === files) this.current = null;
      },
    });
    this.current = files;
    this.handledTo = files.state.position;
    return surviving;
  }
}

const OBJECT_END = 0x7d;
const CARRIAGE_RETURN = 0x0d;

function tagOffset(line: Buffer, end: number): Buffer {
  const text = line.at(-1) === CARRIAGE_RETURN ? line.subarray(0, -1) : line;
  if (text.length <= 2 || text.at(-1) !== OBJECT_END) return line;
  return Buffer.concat([text.subarray(0, -1), Buffer.from(`,"${OUTPUT_OFFSET_KEY}":${end}}`)]);
}
