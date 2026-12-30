import type { UsageInput } from "../shared/input.js";
import { execFile } from "node:child_process";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import { extractGithubComLogin, type GithubLogin } from "./hosts-yml.js";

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

function ghConfigDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  if (env.GH_CONFIG_DIR) return [resolve(env.GH_CONFIG_DIR)];
  const dirs = [join(home, ".config", "gh")];
  if (env.APPDATA) dirs.unshift(join(env.APPDATA, "GitHub CLI"));
  return dirs;
}

async function readLogin(input: UsageInput): Promise<GithubLogin | undefined> {
  if (input.store === "env") {
    const token = process.env[input.locator];
    return token ? { token } : undefined;
  }
  try {
    const raw = await fs.readFile(input.locator, "utf8");
    const login = extractGithubComLogin(raw);
    // Only the host's own configuration may select a login from its system keyring.
    if (
      login &&
      "keyringUser" in login &&
      !ghConfigDirs(process.env, homedir()).includes(dirname(input.locator))
    )
      return undefined;
    return login;
  } catch {
    return undefined;
  }
}

const OPENCODE_COPILOT_PROVIDERS = new Set(["github-copilot", "github-copilot-enterprise"]);

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  { matchHostEnv = false }: { matchHostEnv?: boolean } = {},
): Promise<UsageAccount[]> {
  for (const locator of ["COPILOT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT"]) {
    const value = env[locator];
    if (!value) continue;
    // A session with its own credential must not fall back to the host's account.
    if (matchHostEnv && value !== process.env[locator]) return [];
    return [{ key: "default", input: { store: "env", locator } }];
  }
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  for (const dir of ghConfigDirs(env, home)) {
    const input = { store: "file" as const, locator: join(dir, "hosts.yml") };
    const login = await readLogin(input);
    if (!login || ("keyringUser" in login && home !== homedir())) continue;
    return [{ key: "default", input }];
  }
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

const execFileAsync = promisify(execFile);

async function fetchWithGh(locator: string, user: string): Promise<UsageReport> {
  // Keep keyring credentials inside gh. Pin it to the store we discovered.
  let data: unknown;
  try {
    const { stdout } = await execFileAsync(
      "gh",
      ["api", "--hostname", "github.com", "copilot_internal/user"],
      {
        env: {
          ...process.env,
          GH_CONFIG_DIR: dirname(locator),
          GH_TOKEN: "",
          GITHUB_TOKEN: "",
          GH_PROMPT_DISABLED: "1",
        },
        timeout: 15_000,
        windowsHide: true,
      },
    );
    data = JSON.parse(stdout);
  } catch {
    // Child process errors can include private diagnostics and response bodies.
    throw new Error("GitHub CLI could not fetch Copilot usage");
  }
  const account = z.object({ login: z.string() }).parse(data);
  if (account.login.toLowerCase() !== user.toLowerCase())
    throw new Error("GitHub CLI account changed");
  return usageReport(data);
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
): Promise<UsageReport> {
  const login = await readLogin(input);
  if (!login) throw new Error("Copilot login store no longer exists");
  if ("keyringUser" in login) return fetchWithGh(input.locator, login.keyringUser);

  const res = await fetchApi("https://api.github.com/copilot_internal/user", {
    signal: AbortSignal.timeout(15_000),
    headers: {
      Authorization: `token ${login.token}`,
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

  return usageReport(await res.json());
}

function usageReport(data: unknown): UsageReport {
  const resp = CopilotUsageResponseSchema.parse(data);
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
      snapshot.entitlement === 0 ||
      // GitHub also clears has_quota once a real allowance is used up.
      (snapshot.has_quota === false && !snapshot.entitlement)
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
