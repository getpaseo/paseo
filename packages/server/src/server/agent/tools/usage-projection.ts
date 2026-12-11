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
const BalanceSchema = ProviderUsageBalanceSchema.omit({ shortLabel: true, tone: true });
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
  const error = outcome.status === "error" ? outcome.error : undefined;
  const retryAt = outcome.status === "error" ? outcome.retryAt : undefined;
  const problem = outcome.status === "unavailable" ? outcome.problem : undefined;
  const balances = available?.balances?.length ? available.balances : undefined;
  const details = available?.details?.length ? available.details : undefined;
  return compact({
    sourceId: entry.sourceId,
    sourceLabel: entry.sourceLabel,
    account: entry.account.label,
    refresh: entry.refresh,
    status: outcome.status,
    error,
    retryAt,
    problem,
    fetchedAt: entry.fetchedAt,
    successfulAt: entry.successfulAt,
    stale: outcome.status === "available" ? stale : undefined,
    lastSuccessfulAt: entry.lastSuccessful?.fetchedAt,
    planLabel: available?.planLabel,
    observedAt: available?.observedAt,
    windows: available?.windows,
    balances,
    details,
  });
}

function compact(value: unknown): z.infer<typeof CompactUsageReportSchema> {
  return JSON.parse(JSON.stringify(CompactUsageReportSchema.parse(value)));
}
