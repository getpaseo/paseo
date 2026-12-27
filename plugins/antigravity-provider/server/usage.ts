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
import {
  agyLaunchCacheKey,
  isVersionAtLeast,
  parseSemverTriplet,
  readAgyVersion,
} from "./agy-cli.js";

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

const USAGE_SUBCOMMAND_MIN_VERSION = [1, 5, 22] as const;
const USAGE_FETCH_FAILED_MESSAGE =
  "Antigravity usage command failed or timed out. Check that agy is signed in.";
const PRINT_MODE_TURN_ERROR_MESSAGE =
  "agy -p /usage started a model turn instead of returning quota. Update Antigravity CLI to 1.5.22 or later.";
const UNEXPECTED_USAGE_ARG = /unexpected argument\s+["']?usage["']?/i;
const COMMAND_FAILED_SCHEMA = z.object({
  code: z.number(),
  killed: z.literal(false),
  stdout: z.string(),
  stderr: z.string().optional(),
});

function withDisabledAutoUpdate(env: ProviderLaunch["env"]): ProviderLaunch["env"] {
  const hasExplicitOverride = Object.keys(env).some(
    (key) => key.toLowerCase() === "agy_cli_disable_auto_update",
  );
  if (hasExplicitOverride) return env;
  return { ...env, AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
}

function stableLaunchLocator(launch: ProviderLaunch): string {
  const sortedEnv = Object.fromEntries(
    Object.entries(launch.env).sort(([left], [right]) => (left < right ? -1 : 1)),
  );
  return hashAccountKey(
    JSON.stringify({ command: launch.command, args: launch.args, env: sortedEnv }),
  );
}

function parseUsageEnvelope(stdout: string): z.infer<typeof response> {
  try {
    return response.parse(JSON.parse(stdout));
  } catch (error) {
    if (error instanceof z.ZodError) throw error;
  }
  const lines = stdout.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const trimmed = lines[index]!.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (
      parsed !== null &&
      typeof parsed === "object" &&
      ("status" in parsed || "command" in parsed)
    ) {
      return response.parse(parsed);
    }
  }
  throw new Error(USAGE_FETCH_FAILED_MESSAGE);
}

function readFailedResponse(error: unknown): z.infer<typeof response> {
  const failure = COMMAND_FAILED_SCHEMA.safeParse(error);
  if (!failure.success) throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  let data: z.infer<typeof response>;
  try {
    data = parseUsageEnvelope(failure.data.stdout);
  } catch {
    throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  }
  if (data.status === "SUCCESS") throw new Error(USAGE_FETCH_FAILED_MESSAGE);
  return data;
}

function isUnexpectedUsageArgumentError(error: unknown): boolean {
  const failure = COMMAND_FAILED_SCHEMA.safeParse(error);
  if (!failure.success) return false;
  return UNEXPECTED_USAGE_ARG.test(failure.data.stderr ?? "");
}

function didRunModelTurn(data: z.infer<typeof response>): boolean {
  return (data.num_turns ?? 0) > 0 || Boolean(data.conversation_id?.trim());
}

function handleUsageError(data: z.infer<typeof response>) {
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

function emptyQuotaDetail(
  groups: NonNullable<z.infer<typeof response>["command"]>["data"]["groups"],
): string {
  const emptyGroups = groups.filter((group) => group.buckets.length === 0);
  const descriptions = emptyGroups
    .map((group) => group.description?.trim())
    .filter((description): description is string => Boolean(description));
  if (descriptions.length === 0) return "No usage quota reported by agy";
  const uniqueDescriptions = [...new Set(descriptions)];
  if (uniqueDescriptions.length === 1) return uniqueDescriptions[0]!;
  return emptyGroups
    .flatMap((group) => {
      const description = group.description?.trim();
      if (!description) return [];
      const name = group.name.trim();
      return [name ? `${name}: ${description}` : description];
    })
    .join(" ");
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
  private readonly unsupportedPrintRuntimes = new Set<string>();

  private runUsageCommand(
    launch: ProviderLaunch,
    prefix: readonly string[],
    subcommandArgs: readonly string[],
  ) {
    return execCommand(launch.command, [...prefix, ...subcommandArgs], {
      env: withDisabledAutoUpdate(launch.env),
      timeout: this.options.commandTimeoutMs ?? 18_000,
      maxBuffer: 1024 * 1024,
    });
  }

  private async runPrintUsageFallback(
    launch: ProviderLaunch,
    prefix: readonly string[],
    runtimeKey: string | null,
  ) {
    if (runtimeKey !== null && this.unsupportedPrintRuntimes.has(runtimeKey)) {
      throw new Error(PRINT_MODE_TURN_ERROR_MESSAGE);
    }
    const result = await this.runUsageCommand(launch, prefix, [
      "-p",
      "/usage",
      "--output-format",
      "json",
      "--print-timeout",
      "20s",
    ]);
    return { result, usedPrintMode: true };
  }

  registration(): UsageSourceRegistration {
    return {
      id: "antigravity",
      label: "Antigravity",
      icon: "icon.svg",
      input,
      provider: "antigravity",
      locatorEnvKeys: ["ANTIGRAVITY_HOME"],
      // Each quota check refreshes on Google's backend, and Google publishes no safe
      // polling interval. Google's CLI maintainers ask callers to run it only when the user asks.
      refresh: "manual",
      discover: async (scope) => {
        if (scope.kind === "session" && scope.provider !== "antigravity") return [];
        if (!scope.launch) return [];
        const launch = scope.launch;
        const key = accountKey(launch.env);
        const locator = stableLaunchLocator(launch);
        this.launches.set(locator, launch);
        return [{ key, input: { launch: locator } }];
      },
      fetch: async (value) => {
        const { launch: locator } = input.parse(value);
        const launch = this.launches.get(locator);
        if (!launch) throw new Error("Antigravity launch no longer exists");
        const acpIndex = launch.args.indexOf("acp");
        if (acpIndex < 0) throw new Error("Antigravity launch does not contain the acp subcommand");
        const prefix = launch.args.slice(0, acpIndex);

        let version: string | undefined;
        try {
          version = await readAgyVersion(launch);
        } catch {
          version = undefined;
        }
        const parsedVersion = version ? parseSemverTriplet(version) : null;
        const usePrintFallback =
          parsedVersion !== null && !isVersionAtLeast(parsedVersion, USAGE_SUBCOMMAND_MIN_VERSION);
        const runtimeKey = await agyLaunchCacheKey(launch, prefix);

        let result;
        let usedPrintMode = false;
        try {
          if (usePrintFallback) {
            ({ result, usedPrintMode } = await this.runPrintUsageFallback(
              launch,
              prefix,
              runtimeKey,
            ));
          } else {
            try {
              result = await this.runUsageCommand(launch, prefix, [
                "usage",
                "--output-format",
                "json",
              ]);
            } catch (error) {
              if (parsedVersion === null && isUnexpectedUsageArgumentError(error)) {
                ({ result, usedPrintMode } = await this.runPrintUsageFallback(
                  launch,
                  prefix,
                  runtimeKey,
                ));
              } else {
                throw error;
              }
            }
          }
        } catch (error) {
          if (error instanceof Error && error.message === PRINT_MODE_TURN_ERROR_MESSAGE) {
            throw error;
          }
          // agy can print a structured error before exiting non-zero.
          return handleUsageError(readFailedResponse(error));
        }

        const data = parseUsageEnvelope(result.stdout);
        if (usedPrintMode && didRunModelTurn(data)) {
          if (runtimeKey !== null) this.unsupportedPrintRuntimes.add(runtimeKey);
          throw new Error(PRINT_MODE_TURN_ERROR_MESSAGE);
        }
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
        if (windows.length === 0) {
          return unavailable({ kind: "no_quota", detail: emptyQuotaDetail(groups) });
        }
        return { status: "available", windows };
      },
    };
  }
}
