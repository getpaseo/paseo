import {
  access,
  appendFile,
  open,
  readFile,
  rm,
  stat,
  writeFile,
  type FileHandle,
} from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { z } from "zod";
import { execCommand } from "../../../../utils/spawn.js";
import {
  ensurePrivateDirectory,
  PRIVATE_FILE_MODE,
  writePrivateFileAtomic,
} from "../../../private-files.js";

const RELEASE_BYTES = 16 * 1024 * 1024;

const ProcessRecordSchema = z.object({
  version: z.literal(1),
  agentId: z.string().min(1),
  provider: z.string().min(1),
  /** Null when the agent works in a server Paseo did not start. */
  process: z.object({ pid: z.number().int().positive(), birth: z.string().min(1) }).nullable(),
  /** The process also serves other agents, so it does not end with this one. */
  shared: z.boolean(),
  openedAt: z.number(),
  /** The capability token the process presents to the daemon's agent MCP endpoint. */
  mcpToken: z.string().nullable(),
});
export type ProcessRecord = z.infer<typeof ProcessRecordSchema>;

const offset = z.number().int().nonnegative();
const ProcessStateSchema = z.object({
  /** The daemon has recorded what the output before this offset said. */
  position: offset,
  /** Output before this offset is irrelevant to what the process is doing now. */
  replayFrom: offset,
  /** The turn the process is working on, or null between turns. */
  turnId: z.string().nullable(),
  /** Output up to this offset precedes that turn. */
  turnFrom: offset,
  /** The process had nothing left to do at `position`. */
  settled: z.boolean(),
});
export type ProcessState = z.infer<typeof ProcessStateSchema>;

const NotesSchema = z.record(z.string(), z.unknown());
/** What a provider's adapter needs back that the replayed output does not tell it. */
export type ProcessNotes = z.infer<typeof NotesSchema>;

/** The files that outlive the daemon for one agent process. See docs/agent-process-survival.md. */
export class ProcessFiles {
  private readonly input: string;
  private readonly output: string;
  private readonly errors: string;
  private readonly undelivered: string;
  private readonly record: string;
  private readonly statePath: string;
  private readonly notesPath: string;
  private readonly answeredPath: string;
  private readonly retiredPath: string;
  /** Holds the commands the agent asked Paseo to run. */
  readonly commandsPath: string;
  private stateHandle: FileHandle | null = null;
  private state_: ProcessState = {
    position: 0,
    replayFrom: 0,
    turnId: null,
    turnFrom: 0,
    settled: true,
  };
  private notes_: ProcessNotes = {};
  private releasedTo = 0;
  private stateQueued = false;
  private stateHeld = false;
  private removed = false;
  private writes: Promise<void> = Promise.resolve();

  constructor(
    readonly directory: string,
    private readonly onWriteFailed: (error: unknown) => void = () => undefined,
  ) {
    this.input = path.join(directory, "input");
    this.output = path.join(directory, "output");
    this.errors = path.join(directory, "errors");
    this.undelivered = path.join(directory, "undelivered");
    this.record = path.join(directory, "process.json");
    this.statePath = path.join(directory, "state");
    this.notesPath = path.join(directory, "notes.json");
    this.answeredPath = path.join(directory, "answered");
    this.retiredPath = path.join(directory, "retired");
    this.commandsPath = path.join(directory, "commands");
  }

  async create(): Promise<void> {
    await this.createWithoutStreams();
    await Promise.all([
      execCommand("mkfifo", ["-m", "600", this.input]),
      ...[this.output, this.errors, this.answeredPath].map((file) =>
        writeFile(file, "", { mode: PRIVATE_FILE_MODE }),
      ),
    ]);
  }

  async createWithoutStreams(): Promise<void> {
    ensurePrivateDirectory(this.directory);
    await writeFile(this.statePath, "", { mode: PRIVATE_FILE_MODE });
  }

  /** Null when the process was never recorded or its record cannot be read. */
  async readRecord(): Promise<ProcessRecord | null> {
    try {
      return ProcessRecordSchema.parse(JSON.parse(await readFile(this.record, "utf8")));
    } catch {
      return null;
    }
  }

  /** Reads where an earlier daemon stopped. */
  async restore(): Promise<void> {
    const [line] = (await readFile(this.statePath, "utf8")).split("\n");
    if (line) this.state_ = ProcessStateSchema.parse(JSON.parse(line));
    if (await exists(this.notesPath)) {
      this.notes_ = NotesSchema.parse(JSON.parse(await readFile(this.notesPath, "utf8")));
    }
  }

  /** What the process reads and writes, for its own use. It never sees an end of its input. */
  async openForProcess(): Promise<FileHandle[]> {
    return openAll([
      () => open(this.input, "r+"),
      () => open(this.output, "a"),
      () => open(this.errors, "a"),
    ]);
  }

  /** Fails when nothing reads the input any more. */
  async openForDaemon(): Promise<{ input: FileHandle; output: FileHandle; errors: FileHandle }> {
    const [input, output, errors] = await openAll([
      () => open(this.input, constants.O_WRONLY | constants.O_NONBLOCK),
      () => open(this.output, "r"),
      () => open(this.errors, "r"),
    ]);
    return { input, output, errors };
  }

  get outputPath(): string {
    return this.output;
  }

  get errorsPath(): string {
    return this.errors;
  }

  async errorsSize(): Promise<number> {
    return (await stat(this.errors)).size;
  }

  get state(): ProcessState {
    return this.state_;
  }

  get notes(): ProcessNotes {
    return this.notes_;
  }

  /** Whether a daemon already decided that this process must end. */
  retired(): Promise<boolean> {
    return exists(this.retiredPath);
  }

  /** Whether a daemon ended while it wrote to the process, which may have got none or half of it. */
  inputUncertain(): Promise<boolean> {
    return exists(this.undelivered);
  }

  async answered(): Promise<Set<string>> {
    return new Set((await readFile(this.answeredPath, "utf8")).split("\n").filter(Boolean));
  }

  /** Resolves once everything saved or held before this call is on disk, or failed to be. */
  saved(): Promise<void> {
    if (this.stateHeld) this.saveState({});
    return this.writes;
  }

  saveRecord(record: ProcessRecord): void {
    this.write(() => writePrivateFileAtomic(this.record, JSON.stringify(record)));
  }

  /** Saved together with the next input, so no daemon finds a turn whose prompt was not sent. */
  holdState(update: Partial<ProcessState>): void {
    this.state_ = { ...this.state_, ...update };
    this.stateHeld = true;
  }

  saveState(update: Partial<ProcessState>): void {
    this.state_ = { ...this.state_, ...update };
    this.stateHeld = false;
    if (this.stateQueued) return;
    this.stateQueued = true;
    this.write(async () => {
      this.stateQueued = false;
      this.stateHandle ??= await open(this.statePath, "r+");
      // One write within a page, so a daemon killed here leaves the old state or the new one.
      const line = Buffer.from(`${JSON.stringify(this.state_)}\n`);
      await this.stateHandle.write(line, 0, line.length, 0);
    });
  }

  saveNotes(update: ProcessNotes): void {
    this.notes_ = { ...this.notes_, ...update };
    const notes = JSON.stringify(this.notes_);
    this.write(() => writePrivateFileAtomic(this.notesPath, notes));
  }

  saveAnswered(requestId: string): void {
    this.write(() => appendFile(this.answeredPath, `${requestId}\n`));
  }

  async beginInput(): Promise<void> {
    await writeFile(this.undelivered, "", { mode: PRIVATE_FILE_MODE });
  }

  async endInput(): Promise<void> {
    await rm(this.undelivered, { force: true });
  }

  /** The process must end; a daemon that finds it still running finishes the job. */
  retire(): void {
    this.write(() => writeFile(this.retiredPath, "", { mode: PRIVATE_FILE_MODE }));
  }

  /**
   * Returns the disk space of output that no replay can need. The process keeps appending at the
   * same offsets, so the space is punched out and the file keeps its length. Only Linux can.
   */
  releaseReplayed(): void {
    const end = this.state_.replayFrom;
    if (process.platform !== "linux" || end - this.releasedTo < RELEASE_BYTES) return;
    this.releasedTo = end;
    const range = ["--punch-hole", "--offset", "0", "--length", String(end)];
    this.write(async () => {
      await execCommand("fallocate", [...range, this.output]);
    });
  }

  async remove(): Promise<void> {
    if (!this.removed) {
      this.write(async () => {
        await this.stateHandle?.close();
        await rm(this.directory, { recursive: true, force: true });
      });
      this.removed = true;
    }
    await this.writes;
  }

  private write(operation: () => Promise<void>): void {
    if (this.removed) return;
    this.writes = this.writes.then(operation).catch(this.onWriteFailed);
  }
}

async function exists(file: string): Promise<boolean> {
  return access(file).then(
    () => true,
    () => false,
  );
}

async function openAll(openers: Array<() => Promise<FileHandle>>): Promise<FileHandle[]> {
  const handles: FileHandle[] = [];
  try {
    for (const opener of openers) handles.push(await opener());
    return handles;
  } catch (error) {
    await closeAll(handles);
    throw error;
  }
}

export async function closeAll(handles: readonly FileHandle[]): Promise<void> {
  await Promise.all(handles.map((handle) => handle.close().catch(() => undefined)));
}
