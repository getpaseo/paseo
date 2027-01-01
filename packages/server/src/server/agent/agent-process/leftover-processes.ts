import { readdir } from "node:fs/promises";
import path from "node:path";
import { readProcessBirth, type ProcessIdentity } from "../../../utils/process-birth.js";
import { terminateWithTreeKill } from "../../../utils/tree-kill.js";
import { createPidTarget } from "../../managed-processes/managed-processes.js";
import { ProcessFiles, type ProcessRecord } from "./internal/process-files.js";
import { runningCommands } from "./surviving-command.js";

const GRACEFUL_TERMINATION_MS = 5_000;
const FORCED_TERMINATION_MS = 2_000;

export interface InterruptedProcess {
  files: ProcessFiles;
  record: ProcessRecord;
}

/**
 * Ends every agent process a stopped daemon left running and returns how many there were. Throws
 * when one of them would not end. The supervisor calls this, so this module loads no agent code.
 */
export async function terminateAgentProcesses(paseoHome: string): Promise<number> {
  const live = await readRunning(processDirectory(paseoHome));
  await Promise.all(live.map((found) => endProcess(found)));
  return live.length;
}

export function processDirectory(paseoHome: string): string {
  return path.join(paseoHome, "runtime", "agent-processes");
}

/** Newest first. Removes what a process that is gone, or was never recorded, left behind. */
export async function readRunning(directory: string): Promise<InterruptedProcess[]> {
  const names = await readdir(directory).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  const found = await Promise.all(
    names.map(async (name): Promise<InterruptedProcess | null> => {
      const files = new ProcessFiles(path.join(directory, name));
      const record = await files.readRecord();
      if (record && (!record.process || (await isStillRunning(record.process)))) {
        return { files, record };
      }
      await endCommands(files);
      await files.remove();
      return null;
    }),
  );
  return found
    .filter((process) => process !== null)
    .sort((left, right) => right.record.openedAt - left.record.openedAt);
}

async function isStillRunning({ pid, birth }: ProcessIdentity): Promise<boolean> {
  return (await readProcessBirth(pid)) === birth;
}

/** The files stay when the process does not end, for the next daemon to try again. */
export async function endProcess({ files, record }: InterruptedProcess): Promise<void> {
  files.retire();
  if (record.process) await terminate(record.process);
  await endCommands(files);
  await files.remove();
}

async function endCommands(files: ProcessFiles): Promise<void> {
  const commands = await runningCommands(files.commandsPath);
  await Promise.all(commands.map((command) => terminate(command)));
}

async function terminate({ pid }: ProcessIdentity): Promise<void> {
  const result = await terminateWithTreeKill(createPidTarget(pid), {
    gracefulTimeoutMs: GRACEFUL_TERMINATION_MS,
    forceTimeoutMs: FORCED_TERMINATION_MS,
    ownsProcessGroup: true,
  });
  if (result === "kill-timeout") throw new Error(`Process ${pid} did not exit after SIGKILL`);
}
