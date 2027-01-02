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

const execFileAsync = promisify(execFile);
const GH_TOKEN_TIMEOUT_MS = 10_000;
const GH_SCRUBBED_ENV_KEYS = new Set([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_HOST",
  "GH_CONFIG_DIR",
  "GH_PROMPT_DISABLED",
  "GH_NO_UPDATE_NOTIFIER",
]);

export type GhTokenReader = (
  args: readonly string[],
  env: NodeJS.ProcessEnv,
) => Promise<string | undefined>;

async function runGhAuthToken(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("gh", [...args], {
      env,
      timeout: GH_TOKEN_TIMEOUT_MS,
      windowsHide: true,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

function normalizePath(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function samePath(a: string, b: string): boolean {
  return normalizePath(a) === normalizePath(b);
}

function ghConfigDirs(env: NodeJS.ProcessEnv, home: string): string[] {
  if (env.GH_CONFIG_DIR) return [resolve(env.GH_CONFIG_DIR)];
  if (env.XDG_CONFIG_HOME) return [resolve(join(env.XDG_CONFIG_HOME, "gh"))];
  const dirs = [resolve(join(home, ".config", "gh"))];
  const appData = env.APPDATA || env.AppData;
  if (appData) dirs.unshift(resolve(join(appData, "GitHub CLI")));
  return dirs;
}

function isHostGhConfigDir(configDir: string): boolean {
  const normalized = normalizePath(configDir);
  return ghConfigDirs(process.env, homedir()).some((dir) => normalizePath(dir) === normalized);
}

function ghChildEnv(configDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !GH_SCRUBBED_ENV_KEYS.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  env.GH_CONFIG_DIR = configDir;
  env.GH_PROMPT_DISABLED = "1";
  env.GH_NO_UPDATE_NOTIFIER = "1";
  return env;
}

async function readGhKeyringToken(
  configDir: string,
  login: Extract<GithubLogin, { keyringUser: string }>,
  readGhToken: GhTokenReader,
): Promise<string | undefined> {
  const args = ["auth", "token", "--hostname", "github.com"];
  if (login.multiAccount) args.push("--user", login.keyringUser);
  const raw = await readGhToken(args, ghChildEnv(configDir));
  const token = raw?.trim();
  return token && /^[!-~]+$/.test(token) ? token : undefined;
}

async function readToken(
  input: UsageInput,
  {
    allowHostKeyring = true,
    readGhToken = runGhAuthToken,
  }: { allowHostKeyring?: boolean; readGhToken?: GhTokenReader } = {},
): Promise<string | undefined> {
  if (input.store === "env") return process.env[input.locator];
  let raw: string;
  try {
    raw = await fs.readFile(input.locator, "utf8");
  } catch {
    return undefined;
  }
  const login = extractGithubComLogin(raw);
  if (!login) return undefined;
  if ("token" in login) return login.token;
  const configDir = resolve(dirname(input.locator));
  // Only the host's own configuration may read credentials from the system keyring.
  if (!allowHostKeyring || !isHostGhConfigDir(configDir)) return undefined;
  return readGhKeyringToken(configDir, login, readGhToken);
}

const OPENCODE_COPILOT_PROVIDERS = new Set(["github-copilot", "github-copilot-enterprise"]);

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  {
    matchHostEnv = false,
    readGhToken = runGhAuthToken,
  }: { matchHostEnv?: boolean; readGhToken?: GhTokenReader } = {},
): Promise<UsageAccount[]> {
  for (const locator of ["COPILOT_TOKEN", "GH_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT"]) {
    const value = env[locator];
    if (!value) continue;
    // A session with its own credential must not fall back to the host's account.
    if (matchHostEnv && value !== process.env[locator]) return [];
    return [{ key: "default", input: { store: "env", locator } }];
  }
  const home = matchHostEnv ? env.HOME || env.USERPROFILE || homedir() : homedir();
  const allowHostKeyring = !matchHostEnv || samePath(home, homedir());
  for (const dir of ghConfigDirs(env, home)) {
    const input = { store: "file" as const, locator: join(dir, "hosts.yml") };
    if (await readToken(input, { allowHostKeyring, readGhToken })) {
      return [{ key: "default", input }];
    }
  }
  return [];
}

export async function discover(
  readGhToken: GhTokenReader = runGhAuthToken,
): Promise<UsageAccount[]> {
  return discoverFromEnv(process.env, { readGhToken });
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  readGhToken: GhTokenReader = runGhAuthToken,
): Promise<UsageAccount[]> {
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  const matches =
    scope.provider === "copilot" ||
    (scope.provider === "opencode" && OPENCODE_COPILOT_PROVIDERS.has(modelProvider ?? ""));
  if (!matches) return [];
  return discoverFromEnv(scope.env, { matchHostEnv: true, readGhToken });
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  readGhToken: GhTokenReader = runGhAuthToken,
): Promise<UsageReport> {
  const token = await readToken(input, { readGhToken });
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
