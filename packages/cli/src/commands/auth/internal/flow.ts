import { isCancel, password, text } from "@clack/prompts";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { parseAuthActions } from "@getpaseo/protocol/authentication";
import type { AuthAttempt } from "@getpaseo/protocol/messages";
import { SystemBrowser, type BrowserOpener } from "../../../utils/browser.js";

export interface AttemptReceipt {
  attemptId: string;
  attempt?: AuthAttempt;
  outcome?: "cancelled" | "too_late" | "terminal" | "unknown";
  error?: string;
  next: { observe: string; input?: string; cancel: string };
}

export function receipt(attempt: AuthAttempt, outcome?: AttemptReceipt["outcome"]): AttemptReceipt {
  return {
    attemptId: attempt.id,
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
    const actions = parseAuthActions(attempt.step.actions);
    if (!actions.length && attempt.step.actions.length && !attempt.prompt && !terminal(attempt))
      lines.push("Update the CLI to continue this sign-in");
    for (const action of actions) {
      switch (action.type) {
        case "open_url":
          lines.push(`${action.label}: ${action.url}`);
          break;
        case "show_code":
          lines.push(`${action.instruction}: ${action.code}`);
          break;
        case "copy_command":
          lines.push(`${action.label}: ${action.command}`);
          break;
      }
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

function completedReceipt(attempt: AuthAttempt): AttemptReceipt {
  if (["failed", "expired", "cancelled"].includes(attempt.state)) process.exitCode = 1;
  return receipt(attempt);
}

function nextBrowserUrl(attempt: AuthAttempt, opened: Set<string>): string | undefined {
  const action = parseAuthActions(attempt.step?.actions ?? []).find(
    (candidate) => candidate.type === "open_url" && !opened.has(candidate.url),
  );
  return action?.type === "open_url" ? action.url : undefined;
}

/** Owns observation, prompts and cancellation; sources retain the vendor workflow. */
export async function observeFlow(
  client: Pick<DaemonClient, "subscribeConnectionStatus"> & {
    authentication: Pick<DaemonClient["authentication"], "observeAttempt" | "input" | "cancel">;
  },
  id: string,
  options: {
    wait: boolean;
    interactive: boolean;
    human: boolean;
    openBrowser: boolean;
    browser?: BrowserOpener;
    requestInput?: (
      prompt: NonNullable<AuthAttempt["prompt"]>,
      signal: AbortSignal,
    ) => Promise<string | symbol>;
  },
): Promise<AttemptReceipt> {
  let current: AuthAttempt | undefined;
  let revision = 0;
  let notify!: () => void;
  let changed = new Promise<void>((resolve) => {
    notify = resolve;
  });
  let promptController: AbortController | undefined;
  let interrupted = false;
  let offline = false;
  let bootstrapError: unknown;
  const change = () => {
    revision++;
    promptController?.abort();
    notify();
    changed = new Promise<void>((resolve) => {
      notify = resolve;
    });
  };
  const update = (attempt: AuthAttempt) => {
    current = attempt;
    change();
  };
  const interrupt = () => {
    interrupted = true;
    change();
  };
  const recovery = (): AttemptReceipt =>
    current
      ? receipt(current)
      : {
          attemptId: id,
          next: { observe: `paseo auth observe ${id} --wait`, cancel: `paseo auth cancel ${id}` },
        };
  // Capture the change signal before starting work. A change wins even when the
  // operation also settles in that turn; only the next loop decides what to do.
  const work = async (operation: () => Promise<unknown>): Promise<void> => {
    const before = revision;
    const signal = changed;
    const result = await Promise.race([
      operation().then(
        () => undefined,
        (error) => ({ error }),
      ),
      signal.then(() => undefined),
    ]);
    if (before === revision && result) throw result.error;
  };
  process.on("SIGINT", interrupt);
  let observation: ReturnType<typeof client.authentication.observeAttempt> | undefined;
  let unsubscribe = () => {};
  let connection = () => {};
  try {
    observation = client.authentication.observeAttempt(id);
    unsubscribe = observation.subscribe({
      snapshot: (value) => update(value.attempt),
      update: (message) => {
        if (message.type === "authentication.attempt.update") update(message.payload.attempt);
      },
    });
    connection = client.subscribeConnectionStatus((state) => {
      if (state.status !== "connected") {
        offline = true;
        change();
      }
    });
    // Subscription replay can already contain a newer snapshot than ready.
    void observation.ready.then(
      (value) => {
        if (!current) update(value.attempt);
        return undefined;
      },
      (error) => {
        bootstrapError = error;
        change();
      },
    );
    const opened = new Set<string>();
    const browser = options.browser ?? new SystemBrowser();
    const requestInput =
      options.requestInput ??
      ((prompt, signal) =>
        (prompt.secret ? password : text)({
          message: prompt.label,
          output: process.stderr,
          signal,
        }));
    let displayed = -1;
    let submitted: string | undefined;
    const cancelOnInterrupt = async (): Promise<AttemptReceipt> => {
      process.exitCode = 130;
      try {
        const result = await client.authentication.cancel(id);
        return receipt(result.attempt, result.outcome);
      } catch {
        return {
          ...recovery(),
          outcome: "unknown",
          error:
            "Cancellation could not be confirmed. Resume this attempt to check its outcome; do not start another login.",
        };
      }
    };
    const respond = async (prompt: NonNullable<AuthAttempt["prompt"]>): Promise<void> => {
      promptController = new AbortController();
      const controller = promptController;
      try {
        await work(async () => {
          const answer = await requestInput(prompt, controller.signal);
          if (controller.signal.aborted) return;
          if (isCancel(answer)) {
            interrupt();
            return;
          }
          submitted = prompt.id;
          await client.authentication.input(id, prompt.id, answer as string);
        });
      } catch (error) {
        throw {
          code: "AUTH_INPUT_UNCONFIRMED",
          message: error instanceof Error ? error.message : "Input could not be confirmed.",
          details: recovery(),
        };
      } finally {
        controller.abort();
        promptController = undefined;
      }
    };
    while (true) {
      if (interrupted) return await cancelOnInterrupt();
      if (offline)
        throw {
          code: "AUTH_HOST_OFFLINE",
          message: "Host disconnected. Resume this attempt; do not start another login.",
          details: recovery(),
        };
      if (bootstrapError) throw bootstrapError;
      if (!current) {
        await changed;
        continue;
      }
      if (!options.wait || terminal(current)) {
        return completedReceipt(current);
      }
      if (options.human && displayed !== revision) {
        process.stderr.write(describeAttempt(current) + "\n");
        displayed = revision;
      }
      const url = options.openBrowser ? nextBrowserUrl(current, opened) : undefined;
      if (url) {
        opened.add(url);
        try {
          await work(() => browser.open(url));
        } catch {
          process.stderr.write("Unable to open browser. Open the printed link on this machine.\n");
        }
        continue;
      }
      if (current.prompt && current.prompt.id !== submitted) {
        if (!options.interactive) {
          process.exitCode = 2;
          return receipt(current);
        }
        await respond(current.prompt);
        continue;
      }
      // An acknowledged input is never submitted twice. The authoritative
      // snapshot, not the RPC reply, advances the prompt.
      await changed;
    }
  } finally {
    process.off("SIGINT", interrupt);
    promptController?.abort();
    unsubscribe();
    connection();
    // Release can await an outstanding bootstrap RPC. It must not delay an
    // already authoritative result or interruption after host loss.
    void observation?.release().catch(() => undefined);
  }
}
