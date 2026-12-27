import type { UsageInput } from "../shared/input.js";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  unavailable,
  windowFromUsedPct,
  type UsageWindow,
  type UsageAccount,
  type UsageScope,
  type UsageReport,
  type UsageDetail,
} from "@getpaseo/plugin/server/usage";
import { extractGithubComOAuthToken } from "./hosts-yml.js";

const ApiOptionalStringSchema = z.preprocess(
  (value) => (value == null ? undefined : value),
  z.coerce.string().optional(),
);

const SnapshotSchema = z
  .object({
    has_quota: z.boolean().nullish(),
    entitlement: z.number().nonnegative().nullish(),
    remaining: z.number().nullish(),
    percent_remaining: z.number().nullish(),
    unlimited: z.boolean().optional(),
  })
  .nullish();

const CopilotUsageResponseSchema = z.object({
  copilot_plan: ApiOptionalStringSchema,
  quota_reset_date: ApiOptionalStringSchema,
  quota_reset_date_utc: ApiOptionalStringSchema,
  quota_snapshots: z
    .object({
      premium_interactions: SnapshotSchema,
      chat: SnapshotSchema,
      completions: SnapshotSchema,
    })
    .nullish(),
});

const execFileAsync = promisify(execFile);
const GH_TIMEOUT_MS = 5_000;

/** GitHub CLI keeps its login in the system keyring by default, so hosts.yml often has no token. */
async function readGhToken(hostname: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("gh", ["auth", "token", "--hostname", hostname], {
      timeout: GH_TIMEOUT_MS,
      windowsHide: true,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readToken(input: UsageInput): Promise<string | undefined> {
  if (input.store === "env") return process.env[input.locator];
  if (input.store === "gh") return readGhToken(input.locator);
  try {
    const raw = await fs.readFile(input.locator, "utf8");
    return extractGithubComOAuthToken(raw);
  } catch {
    return undefined;
  }
}

const OPENCODE_COPILOT_PROVIDERS = new Set(["github-copilot", "github-copilot-enterprise"]);

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  { matchHostEnv = false }: { matchHostEnv?: boolean } = {},
): Promise<UsageAccount[]> {
  const candidates: UsageInput[] = [];
  for (const locator of ["COPILOT_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT"]) {
    const value = env[locator];
    if (value && (!matchHostEnv || value === process.env[locator])) {
      candidates.push({ store: "env", locator });
    }
  }
  // File store reflects the host GitHub CLI login (matching Host -> Usage).
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  if (env.APPDATA)
    candidates.push({
      store: "file",
      locator: join(env.APPDATA, "GitHub CLI", "hosts.yml"),
    });
  candidates.push({ store: "file", locator: join(home, ".config", "gh", "hosts.yml") });
  // gh answers for the host login, so a session with its own home must not borrow it.
  if (home === homedir()) candidates.push({ store: "gh", locator: "github.com" });
  for (const input of candidates) if (await readToken(input)) return [{ key: "default", input }];
  return [];
}

export async function discover(): Promise<UsageAccount[]> {
  return discoverFromEnv(process.env);
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
): Promise<UsageAccount[]> {
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  const matches =
    scope.provider === "copilot" ||
    (scope.provider === "opencode" && OPENCODE_COPILOT_PROVIDERS.has(modelProvider ?? ""));
  if (!matches) return [];
  return discoverFromEnv(scope.env, { matchHostEnv: true });
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const token = await readToken(input);
  if (!token) throw new Error("Copilot login store no longer exists");

  const res = await fetchApi("https://api.github.com/copilot_internal/user", {
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `token ${token}`,
      Accept: "application/json",
      "Editor-Version": "vscode/1.96.2",
      "Editor-Plugin-Version": "copilot-chat/0.26.7",
      "User-Agent": "GitHubCopilotChat/0.26.7",
      "X-Github-Api-Version": "2025-04-01",
    },
  });

  if (res.status === 401 || res.status === 403)
    return unavailable({ kind: "rejected", status: res.status });
  if (!res.ok) throw new Error(`Copilot usage API returned ${res.status}`);

  const resp = CopilotUsageResponseSchema.parse(await res.json());
  const details: UsageDetail[] = resp.quota_reset_date
    ? [{ id: "reset", label: "Quota reset", value: resp.quota_reset_date }]
    : [];

  const windows: UsageWindow[] = [];
  for (const [id, label] of [
    ["premium_interactions", "Premium requests"],
    ["chat", "Chat credits"],
    ["completions", "Inline completions"],
  ] as const) {
    const snapshot = resp.quota_snapshots?.[id];
    if (
      !snapshot ||
      snapshot.unlimited ||
      snapshot.has_quota === false ||
      snapshot.entitlement === 0
    )
      continue;
    if (snapshot.percent_remaining != null) {
      windows.push(
        windowFromUsedPct({
          id,
          label,
          utilizationPct: Math.max(0, Math.min(100, 100 - snapshot.percent_remaining)),
          resetsAt: resp.quota_reset_date_utc || resp.quota_reset_date,
        }),
      );
    }
    if (
      id === "premium_interactions" &&
      snapshot.remaining != null &&
      snapshot.entitlement != null
    ) {
      details.push({
        id: "premium_remaining",
        label: "Premium requests remaining",
        value: `${Math.max(0, snapshot.remaining)} / ${snapshot.entitlement}`,
      });
    }
  }

  return {
    status: "available",
    planLabel: resp.copilot_plan || undefined,
    windows,
    balances: [],
    details,
  };
}
