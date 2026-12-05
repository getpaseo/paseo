import { z } from "zod";
import {
  ProviderUsageWindowSchema,
  ProviderUsageBalanceSchema,
  ProviderUsageDetailSchema,
  UsageProblemSchema,
} from "@getpaseo/protocol/messages";
import type { TargetUsageReport } from "../../plugins/usage-sources/index.js";

const WindowSchema = ProviderUsageWindowSchema.omit({
  shortLabel: true,
  summary: true,
  durationSeconds: true,
  tone: true,
});
const BalanceSchema = ProviderUsageBalanceSchema.omit({ tone: true });
const DetailSchema = ProviderUsageDetailSchema.omit({ tone: true });
export const CompactUsageReportSchema = z.object({
  sourceId: z.string(),
  sourceLabel: z.string(),
  account: z.string().optional(),
  refresh: z.enum(["automatic", "manual"]).optional(),
  status: z.enum(["pending", "available", "not_fetched", "unavailable", "error"]),
  fetchedAt: z.string().optional(),
  successfulAt: z.string().optional(),
  lastSuccessfulAt: z.string().optional(),
  stale: z.boolean().optional(),
  planLabel: z.string().optional(),
  observedAt: z.string().optional(),
  error: z.string().optional(),
  retryAt: z.string().optional(),
  problem: UsageProblemSchema.optional(),
  windows: z.array(WindowSchema).optional(),
  balances: z.array(BalanceSchema).optional(),
  details: z.array(DetailSchema).optional(),
});

export function projectCompactUsageReport(
  report: TargetUsageReport,
): z.infer<typeof CompactUsageReportSchema> {
  if (report.status === "pending") return compact(report);
  const { entry, stale } = report;
  const outcome = entry.report;
  const available = outcome.status === "available" ? outcome : entry.lastSuccessful?.report;
  return compact({
    sourceId: entry.sourceId,
    sourceLabel: entry.sourceLabel,
    account: entry.account.label,
    refresh: entry.refresh,
    status: outcome.status,
    ...(outcome.status === "error" ? { error: outcome.error, retryAt: outcome.retryAt } : {}),
    ...(outcome.status === "unavailable" ? { problem: outcome.problem } : {}),
    fetchedAt: entry.fetchedAt,
    successfulAt: entry.successfulAt,
    ...(outcome.status === "available" ? { stale } : {}),
    ...(entry.lastSuccessful ? { lastSuccessfulAt: entry.lastSuccessful.fetchedAt } : {}),
    ...(available
      ? {
          planLabel: available.planLabel,
          observedAt: available.observedAt,
          windows: available.windows,
          ...(available.balances?.length ? { balances: available.balances } : {}),
          ...(available.details?.length ? { details: available.details } : {}),
        }
      : {}),
  });
}

function compact(value: unknown): z.infer<typeof CompactUsageReportSchema> {
  return JSON.parse(JSON.stringify(CompactUsageReportSchema.parse(value)));
}
