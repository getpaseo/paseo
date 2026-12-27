import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { agyArgs, isAtLeast, readAgyVersion } from "./agy-cli.js";
import { antigravitySettings } from "./settings.js";

const input = z.object({ launch: z.string() }).strict();
const response = z.object({
  status: z.string(),
  error: z.string().optional(),
  response: z.string().optional(),
  conversation_id: z.string().optional(),
  num_turns: z.number().optional(),
  command: z
    .object({
      name: z.literal("usage"),
      data: z.object({
        groups: z.array(
          z.object({
            name: z.string(),
            description: z.string().optional(),
            buckets: z.array(
              z.object({
                id: z.string().min(1),
                name: z.string(),
                window: z.string().optional(),
                remaining_fraction: z.number().min(0).nullish(),
                reset_time: z.string().nullish(),
                disabled: z.boolean().optional(),
              }),
            ),
          }),
        ),
      }),
    })
    .optional(),
});

type Response = z.infer<typeof response>;

const AUTOMATIC_REFRESH_INTERVAL_MS = 15 * 60_000;
const USAGE_COMMAND = ["usage", "--output-format", "json"];
// COMPAT(antigravityUsageSubcommand): added in v0.23.0, remove once agy >=1.5.22 is required.
const SLASH_USAGE_COMMAND = ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"];
const MIN_USAGE_COMMAND_VERSION = "1.5.22";
const MIN_SLASH_USAGE_VERSION = "1.5.1";

const USAGE_FETCH_FAILED_MESSAGE =
  "Antigravity usage command failed or timed out. Check that agy is signed in.";
const MODEL_TURN_MESSAGE = `This agy sent /usage to a model instead of reporting quota. Update Antigravity CLI to ${MIN_USAGE_COMMAND_VERSION} or later.`;

const envelope = z.looseObject({ status: z.string() });

function parseEnvelope(text: string) {
  try {
    return envelope.safeParse(JSON.parse(text)).data;
  } catch {
    return undefined;
  }
}

/** Finds agy's answer in its output, which can hold log lines before and after it. */
function readResponse(stdout: string): Response {
  const whole = parseEnvelope(stdout);
  const candidates = whole
    ? [whole]
    : stdout.split("\n").flatMap((line) => parseEnvelope(line) ?? []);
  const answer = candidates.find((candidate) => "command" in candidate) ?? candidates.at(-1);
  if (!answer) throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  return response.parse(answer);
}

class UsageCommandMissingError extends Error {}

function rejectsUsageCommand(error: unknown): boolean {
  const failure = z.object({ stderr: z.string() }).safeParse(error);
  return failure.success && /unexpected argument ["'`]?usage\b/i.test(failure.data.stderr);
}

// agy can print a structured error before exiting non-zero.
function readFailedResponse(error: unknown): Response {
  const failure = z
    .object({ code: z.number(), killed: z.literal(false), stdout: z.string() })
    .safeParse(error);
  if (!failure.success) throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  let data;
  try {
    data = readResponse(failure.data.stdout);
  } catch {
    throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  }
  if (data.status === "SUCCESS") throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  return data;
}

function ranModelTurn(data: Response): boolean {
  return (data.num_turns ?? 0) > 0 || Boolean(data.conversation_id);
}

/** What agy says about groups without quota, such as an administrator hiding it. */
function describeEmptyGroups(groups: readonly { description?: string; buckets: unknown[] }[]) {
  const descriptions = groups
    .filter((group) => group.buckets.length === 0)
    .flatMap((group) => group.description?.trim() || []);
  return [...new Set(descriptions)].join(" ");
}

// Each agent's launch names the agent. The account is the same without it, so agents share one read.
const agentVariables = new Set(["PASEO_AGENT_ID", "PASEO_AGENT_CWD", "PASEO_WORKSPACE_ID"]);

function accountLaunch(launch: ProviderLaunch): ProviderLaunch {
  const env = Object.entries(launch.env)
    .filter(([name]) => !agentVariables.has(name))
    .sort(([left], [right]) => (left < right ? -1 : 1));
  return { command: launch.command, args: launch.args, env: Object.fromEntries(env) };
}

function handleUsageError(data: Response) {
  const message = data.error || data.response || `agy usage returned ${data.status}`;
  if (isApiKeySignIn(message)) {
    return unavailable({
      kind: "no_quota",
      detail:
        "Antigravity reports quota only for Google sign-in. API key billing has no subscription quota.",
    });
  }
  throw new Error(message);
}

function accountKey(env: ProviderLaunch["env"]): string {
  return hashAccountKey(
    path.resolve(
      env.ANTIGRAVITY_HOME ?? path.join(env.HOME ?? homedir(), ".gemini", "antigravity-cli"),
    ),
  );
}

function formatWindowLabel(name: string, window: string | undefined): string {
  if (window?.trim().toLowerCase() === "5h") return "5h";
  return name.trim().replace(/(?:\s+Limit)?\s+Remaining$/i, "");
}

function shortWindow(window: string): string {
  const trimmed = window.trim();
  const normalized = trimmed.toLowerCase();
  if (normalized === "weekly") return "wk";
  if (normalized === "monthly") return "mo";
  return trimmed;
}

function windowDurationSeconds(window: string | undefined): number | undefined {
  switch (window?.trim().toLowerCase()) {
    case "5h":
      return 5 * 3600;
    case "weekly":
      return 7 * 86400;
    default:
      return undefined;
  }
}

function windowSortKey(window: string | undefined): number {
  const duration = windowDurationSeconds(window);
  if (duration !== undefined) return duration;
  if (window?.trim().toLowerCase() === "monthly") return 30 * 86400;
  return Number.POSITIVE_INFINITY;
}

// agy reports the Unix epoch as the reset time of a window nobody has used yet.
function resetTime(value: string | null | undefined): string | null {
  if (!value || Date.parse(value) <= 0) return null;
  return value;
}

// agy has no subscription quota to report when it signs in with an API key.
function isApiKeySignIn(message: string): boolean {
  return /GEMINI_API_KEY|api[ _-]?key/i.test(message);
}

function formatGroupLabel(name: string): string {
  return name
    .trim()
    .replace(/(?:^|\s+)models$/i, "")
    .trim();
}

function formatShortLabel(groupLabel: string, window: string): string {
  const period = shortWindow(window);
  return groupLabel ? `${groupLabel} ${period}` : period;
}

export class Usage {
  constructor(private readonly options: { commandTimeoutMs?: number } = {}) {}

  private readonly launches = new Map<string, ProviderLaunch>();
  /** The version of each launch that spent a model turn on `/usage`, so it is not asked again. */
  private readonly modelTurnVersions = new Map<string, string | undefined>();

  registration(): UsageSourceRegistration {
    return {
      id: "antigravity",
      label: "Antigravity",
      icon: "icon.svg",
      input,
      provider: "antigravity",
      locatorEnvKeys: ["ANTIGRAVITY_HOME"],
      // Each read refreshes the quota on Google's backend, and Google publishes no safe polling
      // interval. Accounts opt in to automatic refresh with the provider's `autoRefreshUsage`.
      refresh: "manual",
      cacheTtlMs: AUTOMATIC_REFRESH_INTERVAL_MS,
      discover: async (scope) => {
        if (scope.kind === "session" && scope.provider !== "antigravity") return [];
        if (!scope.launch) return [];
        const launch = accountLaunch(scope.launch);
        const key = accountKey(launch.env);
        const locator = hashAccountKey(JSON.stringify(launch));
        this.launches.set(locator, launch);
        const settings = scope.kind === "session" ? scope.instance?.settings : undefined;
        const isAutomatic = antigravitySettings.parse(settings ?? {}).autoRefreshUsage;
        return [
          {
            key,
            input: { launch: locator },
            ...(isAutomatic ? { refresh: "automatic" as const } : {}),
          },
        ];
      },
      fetch: async (value) => {
        const { launch: locator } = input.parse(value);
        const launch = this.launches.get(locator);
        if (!launch) throw new Error("Antigravity launch no longer exists");
        if (!launch.args.includes("acp"))
          throw new Error("Antigravity launch does not contain the acp subcommand");
        const data = await this.read(locator, launch);
        if (data.status !== "SUCCESS") return handleUsageError(data);
        if (!data.command) throw new Error("agy did not return usage data");
        const groups = data.command.data.groups;
        const includeGroup = groups.length > 1;
        const windows = groups.flatMap((group) => {
          const groupLabel = formatGroupLabel(group.name);
          // agy returns longer windows (weekly) before shorter ones (5h); sort shortest-first
          // within each group to match Codex and Claude usage cards and sidebar summaries.
          const buckets = [...group.buckets].sort((a, b) => {
            const left = windowSortKey(a.window);
            const right = windowSortKey(b.window);
            if (left === right) return 0;
            return left < right ? -1 : 1;
          });
          return buckets.flatMap((bucket) => {
            if (!bucket.disabled && bucket.remaining_fraction == null) return [];
            // agy can report more than 100% remaining on a weekly bucket.
            const used = bucket.disabled ? null : Math.max(0, 1 - bucket.remaining_fraction!) * 100;
            return [
              windowFromUsedPct({
                id: bucket.id,
                label: [
                  groupLabel,
                  formatWindowLabel(bucket.name, bucket.window),
                  bucket.disabled ? "Disabled" : null,
                ]
                  .filter(Boolean)
                  .join(" · "),
                shortLabel:
                  bucket.window === undefined
                    ? undefined
                    : formatShortLabel(includeGroup ? groupLabel : "", bucket.window),
                summary: !bucket.disabled && bucket.window === "weekly",
                utilizationPct: used,
                durationSeconds: windowDurationSeconds(bucket.window),
                resetsAt: bucket.disabled ? null : resetTime(bucket.reset_time),
                tone: used === null ? "default" : toneFromUsedPct(used),
              }),
            ];
          });
        });
        if (windows.length === 0)
          return unavailable({
            kind: "no_quota",
            detail: describeEmptyGroups(groups) || "No usage quota reported by agy",
          });
        return { status: "available", windows };
      },
    };
  }

  private async read(locator: string, launch: ProviderLaunch): Promise<Response> {
    const deadline = Date.now() + (this.options.commandTimeoutMs ?? 30_000);
    const env = { AGY_CLI_DISABLE_AUTO_UPDATE: "true", ...launch.env };
    const run = async (args: readonly string[]): Promise<Response> => {
      const timeout = deadline - Date.now();
      if (timeout <= 0) throw new Error(USAGE_FETCH_FAILED_MESSAGE);
      let result;
      try {
        result = await execCommand(launch.command, agyArgs(launch, args), {
          env,
          timeout,
          maxBuffer: 1024 * 1024,
        });
      } catch (error) {
        if (rejectsUsageCommand(error)) throw new UsageCommandMissingError();
        return readFailedResponse(error);
      }
      return readResponse(result.stdout);
    };

    const version = await readAgyVersion({ ...launch, env }).catch(() => undefined);
    // Without a version, `agy usage` is safe to try: a CLI that lacks it refuses the argument.
    if (isAtLeast(version ?? "", MIN_USAGE_COMMAND_VERSION) !== false) {
      try {
        return await run(USAGE_COMMAND);
      } catch (error) {
        if (!(error instanceof UsageCommandMissingError)) throw error;
      }
    }
    // An older CLI takes /usage as a prompt, which spends quota.
    if (isAtLeast(version ?? "", MIN_SLASH_USAGE_VERSION) === false) {
      throw new Error(`Update Antigravity CLI to ${MIN_SLASH_USAGE_VERSION} or later.`);
    }
    if (this.modelTurnVersions.has(locator) && this.modelTurnVersions.get(locator) === version) {
      throw new Error(MODEL_TURN_MESSAGE);
    }
    const data = await run(SLASH_USAGE_COMMAND);
    if (ranModelTurn(data)) {
      this.modelTurnVersions.set(locator, version);
      throw new Error(MODEL_TURN_MESSAGE);
    }
    return data;
  }
}
