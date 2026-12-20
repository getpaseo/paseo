import type { UsageInput } from "../shared/input.js";
import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { execCommand } from "@getpaseo/plugin/server";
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

const COPILOT_KEYCHAIN_SERVICE = "copilot-cli";
const COPILOT_KEYCHAIN_TIMEOUT_MS = 2_000;
const SENDABLE_TOKEN = /^[\x21-\x7e]+$/;

export type CopilotKeychainReader = (service: string) => Promise<string | undefined>;
export type GitHubCliTokenReader = (hostname: string) => Promise<string | undefined>;

export interface CopilotCredentialLookup {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  readKeychain?: CopilotKeychainReader;
  readGitHubCli?: GitHubCliTokenReader;
}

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

async function readMacKeychainToken(service: string): Promise<string | undefined> {
  try {
    const { stdout } = await execCommand(
      "/usr/bin/security",
      ["find-generic-password", "-s", service, "-w"],
      { timeout: COPILOT_KEYCHAIN_TIMEOUT_MS },
    );
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readGitHubCliToken(hostname: string): Promise<string | undefined> {
  try {
    const { stdout } = await execCommand("gh", ["auth", "token", "--hostname", hostname], {
      timeout: 5_000,
    });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function readToken(
  input: UsageInput,
  lookup: CopilotCredentialLookup = {},
): Promise<string | undefined> {
  const env = lookup.env ?? process.env;
  let token: string | undefined;
  if (input.store === "env") {
    token = env[input.locator];
  } else if (input.store === "keychain") {
    if ((lookup.platform ?? process.platform) !== "darwin") return undefined;
    token = await (lookup.readKeychain ?? readMacKeychainToken)(input.locator);
  } else if (input.store === "gh") {
    token = await (lookup.readGitHubCli ?? readGitHubCliToken)(input.locator);
  } else {
    try {
      const raw = await fs.readFile(input.locator, "utf8");
      token = extractGithubComOAuthToken(raw);
    } catch {
      return undefined;
    }
  }
  return token && SENDABLE_TOKEN.test(token) ? token : undefined;
}

const OPENCODE_COPILOT_PROVIDERS = new Set(["github-copilot", "github-copilot-enterprise"]);

async function discoverFromEnv(
  env: NodeJS.ProcessEnv,
  {
    matchHostEnv = false,
    ...lookup
  }: CopilotCredentialLookup & { matchHostEnv?: boolean } = {},
): Promise<UsageAccount[]> {
  const candidates: UsageInput[] = [];
  for (const locator of ["COPILOT_TOKEN", "GITHUB_TOKEN", "GITHUB_PAT"]) {
    const value = env[locator];
    if (value && (!matchHostEnv || value === process.env[locator])) {
      candidates.push({ store: "env", locator });
    }
  }
  const platform = lookup.platform ?? process.platform;
  const home = env.HOME || env.USERPROFILE || homedir();
  const hostHome = process.env.HOME || process.env.USERPROFILE || homedir();
  const usesHostHome =
    !matchHostEnv || (!!(env.HOME || env.USERPROFILE) && resolve(home) === resolve(hostHome));
  if (
    platform === "darwin" &&
    usesHostHome
  ) {
    candidates.push({ store: "keychain", locator: COPILOT_KEYCHAIN_SERVICE });
  }
  // File store reflects the host GitHub CLI login (matching Host -> Usage).
  if (env.APPDATA)
    candidates.push({
      store: "file",
      locator: join(env.APPDATA, "GitHub CLI", "hosts.yml"),
    });
  candidates.push({ store: "file", locator: join(home, ".config", "gh", "hosts.yml") });
  if (usesHostHome) candidates.push({ store: "gh", locator: "github.com" });
  for (const input of candidates) {
    if (await readToken(input, { ...lookup, env })) return [{ key: "default", input }];
  }
  return [];
}

export async function discover(lookup: CopilotCredentialLookup = {}): Promise<UsageAccount[]> {
  const env = lookup.env ?? process.env;
  return discoverFromEnv(env, lookup);
}

export async function discoverSession(
  scope: Extract<UsageScope, { kind: "session" }>,
  lookup: CopilotCredentialLookup = {},
): Promise<UsageAccount[]> {
  const modelProvider = scope.model?.includes("/") ? scope.model.split("/", 1)[0] : undefined;
  const matches =
    scope.provider === "copilot" ||
    (scope.provider === "opencode" && OPENCODE_COPILOT_PROVIDERS.has(modelProvider ?? ""));
  if (!matches) return [];
  return discoverFromEnv(scope.env, { ...lookup, matchHostEnv: true });
}

export async function fetchUsage(
  input: UsageInput,
  fetchApi: typeof fetch = fetch,
  lookup: CopilotCredentialLookup = {},
): Promise<UsageReport> {
  const token = await readToken(input, lookup);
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
