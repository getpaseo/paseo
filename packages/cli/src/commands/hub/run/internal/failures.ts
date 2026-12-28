import { HubCommandError } from "../../error.js";
import { describeInputs } from "./inputs.js";
import { isRunnable, type ManualTrigger } from "./manual-trigger.js";

interface RunAttempt {
  trigger: string;
  origin: string;
  project: string | undefined;
  deliveryKey: string;
  keyFromCaller: boolean;
  /** The organization's triggers, or null when they cannot be listed. */
  triggers(): Promise<readonly ManualTrigger[] | null>;
}

/** Turn a failed dispatch into what went wrong and what to do next. */
export async function explainRunFailure(error: unknown, attempt: RunAttempt): Promise<unknown> {
  if (!(error instanceof HubCommandError)) return error;
  const problem = error.hubProblem;
  // Hub answers `project_not_found` for an unknown name when no `default` project exists.
  if (
    attempt.project === undefined &&
    (problem?.code === "trigger_not_found" || problem?.code === "project_not_found")
  ) {
    return explainMissingTrigger(error, attempt);
  }
  if (problem?.code === "invalid_input") {
    return forCorrection(await explainInvalidInput(error, attempt), attempt);
  }
  if (problem?.code === "actor_forbidden") {
    const advice = "Pass --actor <name> with a name listed in the trigger's filters.from_users.";
    return forCorrection(advise(error, advice), attempt);
  }
  if (problem?.status === 401) return explainSignIn(error, attempt.origin);
  // Hub may hold the request already: only the same delivery key makes a retry safe.
  if (
    problem === undefined ||
    problem.status >= 500 ||
    problem.code === "dispatch_conflict" ||
    error.code === "HUB_INVALID_RESPONSE"
  ) {
    return advise(
      error,
      `If Hub received the request, retry with --delivery-key ${attempt.deliveryKey} to avoid starting it twice.`,
    );
  }
  return error;
}

export function explainSignIn(error: unknown, origin: string): unknown {
  if (!(error instanceof HubCommandError) || error.hubProblem?.status !== 401) return error;
  return advise(
    error,
    `Run \`paseo hub login ${origin}\`, or check --api-key and PASEO_HUB_API_KEY.`,
  );
}

// Hub stores a request before rejecting it, and replays the stored one for the same key.
function forCorrection(error: HubCommandError, attempt: RunAttempt): HubCommandError {
  if (!attempt.keyFromCaller) return error;
  return advise(error, "Send the corrected request with a new --delivery-key.");
}

async function explainInvalidInput(
  error: HubCommandError,
  attempt: RunAttempt,
): Promise<HubCommandError> {
  const trigger = (await listForHint(attempt))?.find(({ name }) => name === attempt.trigger);
  const reasons = error.details?.replace(/^input: /gmu, "").replaceAll("\n", "; ");
  return new HubCommandError(
    "HUB_INVALID_INPUT",
    reasons === undefined ? error.message : `${error.message}: ${reasons}`,
    trigger === undefined ? undefined : describeInputs(trigger),
    error.hubProblem,
  );
}

async function explainMissingTrigger(
  error: HubCommandError,
  attempt: RunAttempt,
): Promise<HubCommandError> {
  const triggers = await listForHint(attempt);
  const found = triggers?.find(({ name }) => name === attempt.trigger);
  const notFound = (message: string, details?: string) =>
    new HubCommandError("HUB_TRIGGER_NOT_FOUND", message, details, error.hubProblem);

  if (found === undefined) {
    return notFound(
      `No manual trigger "${attempt.trigger}" on ${attempt.origin}.`,
      triggers === null ? undefined : availableTriggers(triggers),
    );
  }
  if (!found.enabled) {
    return notFound(
      `Trigger "${found.name}" is disabled on ${attempt.origin}.`,
      "Enable it in Hub, then run it again.",
    );
  }
  if (!found.manual) {
    return notFound(
      `Trigger "${found.name}" has no manual.run event on ${attempt.origin}.`,
      "Add `manual.run: {}` under `on` and deploy it.",
    );
  }
  return error;
}

export function availableTriggers(triggers: readonly ManualTrigger[]): string {
  const names = triggers
    .filter(isRunnable)
    .map(({ name }) => name)
    .toSorted();
  return names.length === 0
    ? "No manual triggers yet. Add `manual.run: {}` under `on` and deploy one."
    : `Manual triggers: ${names.join(", ")}`;
}

// A hint is optional: failing to fetch it must not replace the error the person needs.
async function listForHint(attempt: RunAttempt): Promise<readonly ManualTrigger[] | null> {
  try {
    return await attempt.triggers();
  } catch {
    return null;
  }
}

function advise(error: HubCommandError, advice: string): HubCommandError {
  return new HubCommandError(
    error.code,
    error.message,
    error.details === undefined ? advice : `${error.details}\n${advice}`,
    error.hubProblem,
  );
}
