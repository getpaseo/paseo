import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { z } from "zod";
import { applyLaunchWrap, type LaunchWrap } from "../../../utils/launch-wrap.js";
import {
  readProcessBirth,
  waitForProcessEnd,
  type ProcessIdentity,
} from "../../../utils/process-birth.js";
import { spawnProcess, type SpawnProcessOptions } from "../../../utils/spawn.js";
import type { TreeKillTarget } from "../../../utils/tree-kill.js";
import { createPidTarget } from "../../managed-processes/managed-processes.js";
import {
  PRIVATE_DIRECTORY_MODE,
  PRIVATE_FILE_MODE,
  writePrivateFileAtomic,
} from "../../private-files.js";
import { OutputFileStream } from "./internal/output-file-stream.js";

/** Runs the command given after the file, then leaves its exit code in the file. */
const RECORD_EXIT = '"$@"; code=$?; echo "$code" > "$0"; exit "$code"';

const CommandRecordSchema = z.object({
  pid: z.number().int().positive(),
  birth: z.string().min(1),
  outputByteLimit: z.number().int().nonnegative().nullable(),
});
type CommandRecord = z.infer<typeof CommandRecordSchema>;

export interface CommandExit {
  exitCode: number | null;
  signal: string | null;
}

export interface RunCommandInput {
  command: string;
  args: string[];
  wrap?: LaunchWrap;
  options: Omit<SpawnProcessOptions, "stdio" | "detached" | "wrap">;
  /** The most output anyone will ask for. */
  outputByteLimit: number | null;
}

/** A command an agent asked Paseo to run, which goes on when the daemon ends. */
export interface SurvivingCommand {
  id: string;
  process: TreeKillTarget;
  /** Standard output and standard error, in the order they were written. */
  output: Readable;
  outputByteLimit: number | null;
  /** The output starts after the beginning, because only its end was asked for. */
  truncated: boolean;
  /** Resolves once the command ended and all its output was read. */
  exited: Promise<CommandExit>;
  /** Forgets the command. It must have ended. */
  release(): Promise<void>;
}

/** Starts a command whose files live in a directory of their own below `directory`. */
export async function runSurvivingCommand(
  directory: string,
  input: RunCommandInput,
): Promise<SurvivingCommand> {
  const id = randomUUID();
  const files = new CommandFiles(path.join(directory, id));
  await mkdir(files.directory, { recursive: true, mode: PRIVATE_DIRECTORY_MODE });
  const sink = await open(files.output, "a", PRIVATE_FILE_MODE);
  try {
    const { command, args } = applyLaunchWrap(input, input.wrap);
    const child = spawnProcess("/bin/sh", ["-c", RECORD_EXIT, files.exit, command, ...args], {
      ...input.options,
      stdio: ["ignore", sink.fd, sink.fd],
      detached: true,
    });
    const ended = new Promise<CommandExit>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (exitCode, signal) => resolve({ exitCode, signal }));
    });
    ended.catch(() => undefined);
    const { pid } = child;
    const birth = pid === undefined ? null : await readProcessBirth(pid);
    if (pid !== undefined && birth) {
      await files.save({ pid, birth, outputByteLimit: input.outputByteLimit });
    }
    const { outputByteLimit } = input;
    return await follow({ id, files, process: child, ended, outputByteLimit, start: 0 });
  } finally {
    await sink.close();
  }
}

/** The commands an earlier daemon started below `directory`, whether or not they still run. */
export async function resumeSurvivingCommands(directory: string): Promise<SurvivingCommand[]> {
  const commands = await readCommands(directory);
  return Promise.all(
    commands.map(async ({ id, files, record }) => {
      const { size } = await stat(files.output);
      const { outputByteLimit } = record;
      return follow({
        id,
        files,
        process: createPidTarget(record.pid),
        ended: waitForProcessEnd(record).then(() => files.readExit()),
        outputByteLimit,
        start: outputByteLimit === null ? 0 : Math.max(0, size - outputByteLimit),
      });
    }),
  );
}

/** The commands below `directory` that still run. */
export async function runningCommands(directory: string): Promise<ProcessIdentity[]> {
  const commands = await readCommands(directory);
  const births = await Promise.all(commands.map(({ record }) => readProcessBirth(record.pid)));
  return commands.flatMap(({ record }, index) => (births[index] === record.birth ? [record] : []));
}

async function follow(input: {
  id: string;
  files: CommandFiles;
  process: TreeKillTarget;
  ended: Promise<CommandExit>;
  outputByteLimit: number | null;
  start: number;
}): Promise<SurvivingCommand> {
  const { id, files, process, ended, outputByteLimit, start } = input;
  const output = new OutputFileStream({
    handle: await open(files.output, "r"),
    path: files.output,
    start,
  });
  const exited = ended.finally(async () => {
    output.finish();
    await finished(output, { writable: false }).catch(() => undefined);
  });
  exited.catch(() => undefined);
  return {
    id,
    process,
    output,
    outputByteLimit,
    truncated: start > 0,
    exited,
    release: () => rm(files.directory, { recursive: true, force: true }),
  };
}

class CommandFiles {
  readonly output: string;
  readonly exit: string;
  private readonly record: string;

  constructor(readonly directory: string) {
    this.output = path.join(directory, "output");
    this.exit = path.join(directory, "exit");
    this.record = path.join(directory, "command.json");
  }

  async save(record: CommandRecord): Promise<void> {
    await writePrivateFileAtomic(this.record, JSON.stringify(record));
  }

  async read(): Promise<CommandRecord | null> {
    try {
      return CommandRecordSchema.parse(JSON.parse(await readFile(this.record, "utf8")));
    } catch {
      return null;
    }
  }

  /** A command that was killed together with its shell left no exit code. */
  async readExit(): Promise<CommandExit> {
    const code = Number.parseInt(await readFile(this.exit, "utf8").catch(() => ""), 10);
    return Number.isNaN(code)
      ? { exitCode: null, signal: "SIGKILL" }
      : { exitCode: code, signal: null };
  }
}

async function readCommands(
  directory: string,
): Promise<Array<{ id: string; files: CommandFiles; record: CommandRecord }>> {
  const ids = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const commands = await Promise.all(
    ids.map(async (id) => {
      const files = new CommandFiles(path.join(directory, id));
      const record = await files.read();
      return record ? [{ id, files, record }] : [];
    }),
  );
  return commands.flat();
}
