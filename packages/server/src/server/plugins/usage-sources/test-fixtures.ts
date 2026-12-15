import type { UsageReport } from "@getpaseo/plugin/server/usage";
import { z } from "zod";

export const isolatedProviderUsageEnv = {
  CLAUDE_ISOLATING_FLAGS: ["--settings", "--setting-sources", "--bare"] as const,
  CODEX_ISOLATING_FLAGS: [
    "-c",
    "--config",
    "-p",
    "--profile",
    "--oss",
    "--local-provider",
    "--remote",
    "--remote-auth-token-env",
    "--startup-sign-out",
  ] as const,
};

export async function fetchFixtureClaudeUsage(
  input: { accessToken: string; accountKey?: string },
  fetchApi: typeof fetch,
): Promise<UsageReport> {
  let verifiedAccountKey = input.accountKey;
  if (input.accountKey) {
    const profileResponse = await fetchApi("https://api.anthropic.com/api/oauth/profile", {
      headers: { Authorization: `Bearer ${input.accessToken}` },
    });
    if (!profileResponse.ok) {
      return {
        status: "unavailable",
        problem: { kind: "rejected", status: profileResponse.status },
      };
    }
    const profile = (await profileResponse.json()) as {
      account: { uuid: string };
      organization: { uuid: string };
    };
    verifiedAccountKey = `${profile.account.uuid}.${profile.organization.uuid}`;
  }
  const response = await fetchApi("https://api.anthropic.com/api/oauth/usage", {
    headers: { Authorization: `Bearer ${input.accessToken}` },
  });
  if (!response.ok) throw new Error(`Claude usage API returned ${response.status}`);
  if (input.accountKey && verifiedAccountKey !== input.accountKey) {
    throw new Error(
      "This Claude login now belongs to a different account. Refresh the usage list.",
    );
  }
  const body = (await response.json()) as {
    five_hour?: { utilization?: number };
    seven_day?: { utilization?: number };
  };
  const windows = [
    body.five_hour?.utilization === undefined
      ? null
      : {
          id: "five_hour",
          label: "Session",
          shortLabel: "5h",
          summary: true,
          usedPct: body.five_hour.utilization,
        },
    body.seven_day?.utilization === undefined
      ? null
      : {
          id: "weekly",
          label: "Weekly",
          shortLabel: "wk",
          summary: true,
          usedPct: body.seven_day.utilization,
        },
  ].filter((window) => window !== null);
  return { status: "available", windows };
}

const codexWindowSchema = z.object({
  used_percent: z.number(),
  limit_window_seconds: z.number().optional(),
  reset_at: z.number().optional(),
});

const codexApiWindowSchema = z.object({
  used_percent: z.number(),
  reset_at: z.number(),
  limit_window_seconds: z.number(),
});

const codexPayloadSchema = z.object({
  rate_limit: z
    .object({
      primary_window: codexApiWindowSchema.nullish(),
      secondary_window: codexApiWindowSchema.nullish(),
    })
    .nullish(),
  additional_rate_limits: z
    .array(
      z.object({
        limit_name: z.string(),
        metered_feature: z.string(),
        rate_limit: z
          .object({
            primary_window: codexWindowSchema.nullish(),
            secondary_window: codexWindowSchema.nullish(),
          })
          .nullish(),
      }),
    )
    .nullish(),
});

function codexWindow(
  value: z.infer<typeof codexWindowSchema> | null | undefined,
  id: string,
  label: string,
  summary: boolean,
) {
  if (!value) return null;
  const seconds = value.limit_window_seconds;
  return {
    id,
    label,
    ...(seconds === 18_000 ? { shortLabel: "5h" } : {}),
    ...(seconds === 604_800 ? { shortLabel: "wk" } : {}),
    summary,
    usedPct: value.used_percent,
    ...(value.reset_at !== undefined
      ? { resetsAt: new Date(value.reset_at * 1000).toISOString() }
      : {}),
  };
}

export function codexWindowUsageReport(payload: unknown): UsageReport {
  const response = codexPayloadSchema.parse(payload);
  const windows = [
    codexWindow(response.rate_limit?.primary_window, "session", "Session", true),
    codexWindow(response.rate_limit?.secondary_window, "weekly", "Weekly", true),
    ...(response.additional_rate_limits ?? []).flatMap((limit) => [
      codexWindow(
        limit.rate_limit?.primary_window,
        `${limit.metered_feature}:5h`,
        `${limit.limit_name} · 5-hour`,
        false,
      ),
      codexWindow(
        limit.rate_limit?.secondary_window,
        `${limit.metered_feature}:weekly`,
        `${limit.limit_name} · Weekly`,
        false,
      ),
    ]),
  ].filter((window) => window !== null);
  return { status: "available", windows };
}
