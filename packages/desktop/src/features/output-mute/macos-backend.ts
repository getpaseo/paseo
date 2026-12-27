import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { Socket } from "node:net";
import {
  logTransition,
  type OutputMuteBackend,
  type OutputMuteLog,
  type OutputMuteTransition,
} from "./backend.js";

const RESPONSE_TIMEOUT_MS = 2_000;

/** One line of the helper's stdout. The helper ships with the app, so the two always agree. */
type HelperMessage =
  | { type: "settled"; id: number }
  | ({ type: "transition" } & OutputMuteTransition);

interface PendingRequest {
  resolve(): void;
  reject(error: Error): void;
}

interface Helper {
  request(desiredMuted: boolean): Promise<void>;
}

/**
 * Drives the CoreAudio helper in `native/output-mute`, which stays running after the first mute.
 * It unmutes by itself when its stdin closes, so it also covers this process dying.
 */
export function createMacOsOutputMuteBackend({
  helperPath,
  log,
  startHelper = (path) => spawn(path, [], { stdio: "pipe" }),
  timeoutMs = RESPONSE_TIMEOUT_MS,
}: {
  helperPath: string;
  log: OutputMuteLog;
  startHelper?: (helperPath: string) => ChildProcessWithoutNullStreams;
  timeoutMs?: number;
}): OutputMuteBackend {
  let helper: Helper | null = null;

  function connectHelper(): Helper {
    const child = startHelper(helperPath);
    letProcessExitWithout(child);

    const pending = new Map<number, PendingRequest>();
    let nextId = 1;

    function handleLine(line: string): void {
      const message = parseHelperMessage(line);
      if (!message) {
        log.warn("[output-mute] unreadable helper output", line);
      } else if (message.type === "transition") {
        logTransition(log, message);
      } else {
        pending.get(message.id)?.resolve();
      }
    }

    function handleEnd(error: Error): void {
      if (helper === started) {
        helper = null;
        log.warn("[output-mute] helper stopped", error.message);
      }
      for (const request of pending.values()) request.reject(error);
    }

    const started: Helper = {
      request(desiredMuted) {
        const id = nextId;
        nextId += 1;
        return new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            settle(() => reject(new Error(`helper did not respond within ${timeoutMs} ms`)));
          }, timeoutMs);
          function settle(finish: () => void): void {
            clearTimeout(timer);
            pending.delete(id);
            finish();
          }
          pending.set(id, {
            resolve: () => settle(resolve),
            reject: (error) => settle(() => reject(error)),
          });
          child.stdin.write(`set ${id} ${desiredMuted ? "muted" : "unmuted"}\n`);
        });
      },
    };

    createInterface({ input: child.stdout }).on("line", handleLine);
    child.stderr.on("data", (data: Buffer) => {
      log.warn("[output-mute] helper error", data.toString().trim());
    });
    // Writing to a helper that is gone. Its exit reports the failure.
    child.stdin.on("error", () => {});
    child.on("error", handleEnd);
    child.on("exit", (code, signal) => {
      handleEnd(new Error(`helper exited with ${signal ?? `code ${code}`}`));
    });
    return started;
  }

  return {
    async setDesiredMuted(desiredMuted) {
      if (!helper) {
        // Only a running helper can have muted anything.
        if (!desiredMuted) return;
        helper = connectHelper();
      }
      await helper.request(desiredMuted);
    },
  };
}

function parseHelperMessage(line: string): HelperMessage | null {
  try {
    return JSON.parse(line) as HelperMessage;
  } catch {
    return null;
  }
}

function letProcessExitWithout(child: ChildProcessWithoutNullStreams): void {
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    // Piped stdio is a socket, which the types leave out.
    (stream as unknown as Socket).unref();
  }
}
