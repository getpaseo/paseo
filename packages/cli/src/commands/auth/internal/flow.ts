import { isCancel, password, text } from "@clack/prompts";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { AuthAttempt } from "@getpaseo/protocol/messages";
import { SystemBrowser } from "../../../utils/browser.js";

export interface AttemptReceipt {
  attempt: AuthAttempt;
  outcome?: "cancelled" | "too_late" | "terminal";
  next: { observe: string; input?: string; cancel: string };
}

export function receipt(attempt: AuthAttempt, outcome?: AttemptReceipt["outcome"]): AttemptReceipt {
  return {
    attempt,
    ...(outcome ? { outcome } : {}),
    next: {
      observe: `paseo auth observe ${attempt.id} --wait`,
      ...(attempt.prompt
        ? { input: `paseo auth input ${attempt.id} --prompt ${attempt.prompt.id} --stdin` }
        : {}),
      cancel: `paseo auth cancel ${attempt.id}`,
    },
  };
}

export function describeAttempt(attempt: AuthAttempt): string {
  const lines = [
    `Attempt ${attempt.id}: ${attempt.state}`,
    `Source: ${attempt.sourceId}; method: ${attempt.methodId}`,
    `Attempt deadline: ${attempt.deadline}`,
  ];
  if (attempt.step) {
    lines.push(attempt.step.message);
    if (attempt.step.expiresAt) lines.push(`Step deadline: ${attempt.step.expiresAt}`);
    for (const action of attempt.step.actions) {
      lines.push(
        action.type === "open_url"
          ? `${action.label}: ${action.url}`
          : `${action.instruction}: ${action.code}`,
      );
    }
  }
  if (attempt.prompt)
    lines.push(
      `Input required: ${attempt.prompt.label}${attempt.prompt.secret ? " (secret)" : ""}; prompt ${attempt.prompt.id}`,
    );
  if (attempt.error) lines.push(attempt.error);
  return lines.join("\n");
}

function terminal(attempt: AuthAttempt): boolean {
  return ["succeeded", "failed", "cancelled", "expired"].includes(attempt.state);
}

async function openActions(attempt: AuthAttempt, opened: Set<string>): Promise<void> {
  if (!attempt.step) return;
  for (const action of attempt.step.actions) {
    if (action.type !== "open_url" || opened.has(action.url)) continue;
    opened.add(action.url);
    await new SystemBrowser().open(action.url).catch(() => {
      process.stderr.write("Unable to open browser. Open the printed link on this machine.\n");
    });
  }
}

/** Owns observation, prompts and cancellation; sources retain the vendor workflow. */
export async function observeFlow(
  client: DaemonClient,
  id: string,
  options: {
    wait: boolean;
    interactive: boolean;
    human: boolean;
    openBrowser: boolean;
  },
): Promise<AttemptReceipt> {
  const observation = client.authentication.observeAttempt(id);
  let current = (await observation.ready).attempt;
  let revision = 0;
  let wake: (() => void) | undefined;
  let promptController: AbortController | undefined;
  let interrupted = false;
  let offline = false;
  const update = (attempt: AuthAttempt) => {
    current = attempt;
    revision++;
    promptController?.abort();
    wake?.();
  };
  const unsubscribe = observation.subscribe({
    snapshot: (value) => update(value.attempt),
    update: (message) => {
      if (message.type === "authentication.attempt.update") update(message.payload.attempt);
    },
  });
  const connection = client.subscribeConnectionStatus((state) => {
    if (state.status !== "connected") {
      offline = true;
      promptController?.abort();
      wake?.();
    }
  });
  const interrupt = () => {
    interrupted = true;
    promptController?.abort();
    wake?.();
  };
  process.on("SIGINT", interrupt);
  const opened = new Set<string>();
  let displayed = -1;
  try {
    while (true) {
      if (interrupted) {
        const result = await client.authentication.cancel(id).catch(() => {
          throw {
            code: "AUTH_CANCEL_UNCONFIRMED",
            message:
              "Cancellation could not be confirmed. Resume the attempt to check its outcome.",
            details: receipt(current),
          };
        });
        process.exitCode = 130;
        return receipt(result.attempt, result.outcome);
      }
      if (offline)
        throw {
          code: "AUTH_HOST_OFFLINE",
          message: "Host disconnected. Resume this attempt; do not start another login.",
          details: receipt(current),
        };
      if (!options.wait || terminal(current)) {
        if (["failed", "expired", "cancelled"].includes(current.state)) process.exitCode = 1;
        return receipt(current);
      }
      if (options.human && displayed !== revision) {
        process.stderr.write(describeAttempt(current) + "\n");
        displayed = revision;
      }
      if (options.openBrowser) await openActions(current, opened);
      if (current.prompt) {
        if (!options.interactive) {
          process.exitCode = 2;
          return receipt(current);
        }
        const prompt = current.prompt;
        promptController = new AbortController();
        const value = await (prompt.secret ? password : text)({
          message: prompt.label,
          output: process.stderr,
          signal: promptController.signal,
        });
        // Every snapshot replacement, host loss and interrupt aborts this prompt.
        const wasAborted = promptController.signal.aborted;
        promptController = undefined;
        if (wasAborted) continue;
        if (isCancel(value)) {
          interrupt();
          continue;
        }
        try {
          await client.authentication.input(id, prompt.id, value);
        } catch (error) {
          throw {
            code: "AUTH_INPUT_UNCONFIRMED",
            message: error instanceof Error ? error.message : "Input could not be confirmed.",
            details: receipt(current),
          };
        }
        // Never repeat an input after a lost reply. Wait for the authoritative new snapshot.
        if (current.prompt?.id === prompt.id)
          await new Promise<void>((resolve) => {
            wake = resolve;
          });
        wake = undefined;
      } else {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        wake = undefined;
      }
    }
  } finally {
    process.off("SIGINT", interrupt);
    promptController?.abort();
    unsubscribe();
    connection();
    await observation.release().catch(() => undefined);
  }
}
