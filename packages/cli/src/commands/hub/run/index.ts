import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Command } from "commander";
import {
  isHumanOutput,
  withOutput,
  type CommandOptions,
  type OutputSchema,
  type SingleResult,
} from "../../../output/index.js";
import { addJsonOption, collectMultiple } from "../../../utils/command-options.js";
import { resolveHubCredential, resolveHubOrigin } from "../authority.js";
import type { HubCredentialStore } from "../credentials.js";
import { HubCommandError } from "../error.js";
import { addHubResolutionHelp } from "../help.js";
import type { HubHttpClient } from "../hub-client/index.js";
import { reportHubProgress, type HubReporter } from "../reporter.js";
import { availableTriggers, explainRunFailure, explainSignIn } from "./internal/failures.js";
import {
  assertDeclared,
  encodeInvocation,
  missingInputs,
  parseInputFlags,
  type InputValue,
} from "./internal/inputs.js";
import { isRunnable, readManualTrigger, type ManualTrigger } from "./internal/manual-trigger.js";
import { askInputs, chooseTrigger, type HubRunPrompts } from "./internal/prompts.js";

export { terminalRunPrompts, type HubRunPrompts } from "./internal/prompts.js";

const DEFAULT_ACTOR = "paseo-cli";

interface HubRunResult {
  origin: string;
  triggerRunId: string;
  configuredTriggerName: string;
  workflowStatus: string;
  deliveryKey: string;
  providerEventReceiptId: string;
}

const schema: OutputSchema<HubRunResult> = {
  idField: "triggerRunId",
  columns: [
    { header: "TRIGGER", field: "configuredTriggerName" },
    { header: "RUN ID", field: "triggerRunId" },
    { header: "STATUS", field: "workflowStatus" },
    { header: "HUB", field: "origin" },
  ],
};

export type HubRunOptions = Pick<CommandOptions, "json" | "quiet" | "format"> & {
  input?: string[];
  promptFile?: string;
  actor?: string;
  deliveryKey?: string;
  project?: string;
  hub?: string;
  apiKey?: string;
};

export interface HubRunDependencies {
  env: Readonly<Record<string, string | undefined>>;
  credentials: HubCredentialStore;
  hub: Pick<HubHttpClient, "listTriggers" | "dispatchManualRun">;
  reporter: HubReporter;
  cwd(): string;
  isInteractive(): boolean;
  prompts: HubRunPrompts;
}

export async function runHubRun(
  triggerArgument: string | undefined,
  promptArgument: string | undefined,
  options: HubRunOptions,
  dependencies: HubRunDependencies,
): Promise<SingleResult<HubRunResult>> {
  const flags = parseInputFlags(options.input ?? []);
  const prompt = await readPrompt(promptArgument, options.promptFile, dependencies.cwd());
  const canAsk = dependencies.isInteractive() && isHumanOutput(options);
  if (triggerArgument === undefined && !canAsk) throw triggerRequired();

  const resolution = {
    options: { origin: options.hub, apiKey: options.apiKey },
    env: dependencies.env,
    credentials: dependencies.credentials,
  };
  const origin = resolveHubOrigin(resolution);
  const credential = resolveHubCredential({ ...resolution, origin });
  const triggers = organizationTriggers(dependencies.hub, origin, credential);

  const name = triggerArgument ?? (await pickTrigger(triggers, origin, dependencies.prompts));
  const { inputs, unchecked } =
    flags.length > 0 || canAsk
      ? await completeInputs({ name, flags, prompt, canAsk, dependencies, triggers })
      : { inputs: flags, unchecked: undefined };

  reportHubProgress(dependencies.reporter, options, `Running ${name} on ${origin}`);
  const deliveryKey = options.deliveryKey ?? randomUUID();
  try {
    const run = await dependencies.hub.dispatchManualRun(origin, credential, {
      // Required by Hub, and ignored when the name belongs to an organization trigger.
      projectSlug: options.project ?? "default",
      trigger: name,
      actor: options.actor ?? DEFAULT_ACTOR,
      deliveryKey,
      input: encodeInvocation(inputs, prompt),
    });
    // Said once Hub has accepted: a failed `--json` run keeps stderr as the error alone.
    if (unchecked !== undefined) {
      dependencies.reporter.progress(`Input names were not checked: ${unchecked}.`);
    }
    return { type: "single", data: { ...run, origin }, schema };
  } catch (error) {
    throw await explainRunFailure(error, {
      trigger: name,
      origin,
      project: options.project,
      deliveryKey,
      keyFromCaller: options.deliveryKey !== undefined,
      triggers,
    });
  }
}

export function addHubRunCommand(parent: Command, dependencies: HubRunDependencies): void {
  addJsonOption(
    addHubResolutionHelp(
      parent
        .command("run")
        .description("Run a manual trigger")
        .argument("[trigger]", "Trigger name. Omit in a terminal to pick one")
        .argument("[prompt]", "Text the trigger receives as ${{ paseo.prompt }}")
        .option(
          "-i, --input <name=value>",
          "Set a declared input (repeatable)",
          collectMultiple,
          [],
        )
        .option("--prompt-file <path>", "Read the prompt from a UTF-8 text file")
        .option("--actor <name>", "Name checked against filters.from_users", DEFAULT_ACTOR)
        .option("--delivery-key <key>", "Reuse on retry to avoid starting a second run")
        .option("-p, --project <slug>", "Run a trigger from a legacy project bundle")
        .option("--hub <origin>", "Paseo Hub origin")
        .option("--api-key <secret>", "Organization API key")
        // An unquoted prompt must fail instead of silently losing every word after the first.
        .allowExcessArguments(false)
        .addHelpText(
          "after",
          '\nExamples:\n  paseo hub run triage\n  paseo hub run deploy -i environment=staging "ship the hotfix"\n  RUN_ID=$(paseo hub run triage --prompt-file report.md --quiet)\n',
        ),
    ),
  ).action(
    withOutput(async (...args) => {
      const trigger = args[0] as string | undefined;
      const prompt = args[1] as string | undefined;
      const options = args.at(-2) as HubRunOptions;
      return runHubRun(trigger, prompt, options, dependencies);
    }),
  );
}

type OrganizationTriggers = () => Promise<readonly ManualTrigger[] | null>;

/** Listed at most once, and only when needed. `null`: the credential may only dispatch. */
function organizationTriggers(
  hub: Pick<HubHttpClient, "listTriggers">,
  origin: string,
  credential: string,
): OrganizationTriggers {
  let listed: Promise<readonly ManualTrigger[] | null> | undefined;
  const list = async () => {
    try {
      const documents = await hub.listTriggers(origin, credential);
      return documents.flatMap((document) => readManualTrigger(document) ?? []);
    } catch (error) {
      if (error instanceof HubCommandError && error.hubProblem?.status === 403) return null;
      throw explainSignIn(error, origin);
    }
  };
  return () => (listed ??= list());
}

async function pickTrigger(
  triggers: OrganizationTriggers,
  origin: string,
  prompts: HubRunPrompts,
): Promise<string> {
  const listed = await triggers();
  if (listed === null) throw triggerRequired();
  const names = listed
    .filter(isRunnable)
    .map(({ name }) => name)
    .toSorted();
  if (names.length === 0) {
    throw new HubCommandError(
      "HUB_TRIGGER_NOT_FOUND",
      `Nothing to run on ${origin}.`,
      availableTriggers(listed),
    );
  }
  return chooseTrigger(prompts, names);
}

async function completeInputs(input: {
  name: string;
  flags: InputValue[];
  prompt: string;
  canAsk: boolean;
  dependencies: HubRunDependencies;
  triggers: OrganizationTriggers;
}): Promise<{ inputs: InputValue[]; unchecked?: string }> {
  const { name, flags, prompt, canAsk, dependencies } = input;
  const listed = await input.triggers();
  const trigger = listed?.find((candidate) => candidate.name === name);
  if (trigger === undefined) {
    if (flags.length === 0) return { inputs: flags };
    const unchecked =
      listed === null
        ? "this credential cannot list triggers (configuration:validate)"
        : `no readable organization trigger "${name}"`;
    return { inputs: flags, unchecked };
  }
  // A trigger that cannot run gets Hub's answer, not questions about its inputs.
  if (!isRunnable(trigger)) return { inputs: flags };
  assertDeclared(trigger, flags);
  if (!canAsk) return { inputs: flags };
  const missing = missingInputs(trigger, flags, prompt);
  return { inputs: [...flags, ...(await askInputs(dependencies.prompts, missing))] };
}

async function readPrompt(
  argument: string | undefined,
  file: string | undefined,
  cwd: string,
): Promise<string> {
  if (file === undefined) return argument?.trim() ?? "";
  if (argument !== undefined) {
    throw new HubCommandError(
      "HUB_RUN_PROMPT_CONFLICT",
      "Pass the prompt as a prompt argument or --prompt-file, not both.",
    );
  }
  const filePath = path.resolve(cwd, file);
  try {
    return (await readFile(filePath, "utf8")).trim();
  } catch {
    throw new HubCommandError(
      "HUB_RUN_PROMPT_UNREADABLE",
      `Could not read the prompt file ${filePath}.`,
    );
  }
}

function triggerRequired(): HubCommandError {
  return new HubCommandError(
    "HUB_TRIGGER_REQUIRED",
    "Name the trigger to run: paseo hub run <trigger>",
  );
}
