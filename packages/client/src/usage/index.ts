import type { UsageReportEntry } from "@getpaseo/protocol/messages";
import type { DaemonClient } from "../daemon-client.js";
import { toRequestOptions, type PaseoRequestOptions } from "../request-options/index.js";

/** One account's usage, from a provider or a plugin's usage source. */
export type PaseoUsageReportEntry = UsageReportEntry;

export interface PaseoUsageListOptions extends PaseoRequestOptions {
  /** Only the reports for the account this agent runs on. Excludes `reportIds`. */
  agentId?: string;
  /** Read the sources again instead of answering from the host's cache. */
  forceRefresh?: boolean;
  reportIds?: string[];
  /** Called with each report as the host produces it. An older host calls it for none. */
  onReport?: (report: PaseoUsageReportEntry) => void;
}

export interface PaseoUsageActions {
  list(options?: PaseoUsageListOptions): Promise<{ reports: PaseoUsageReportEntry[] }>;
}

export function createUsageActions(
  client: Pick<DaemonClient, "listUsageReports">,
): PaseoUsageActions {
  return {
    list: async ({ onReport, requestId, timeoutMs, ...query } = {}) => {
      const { reports } = await client.listUsageReports(
        { ...query, ...toRequestOptions({ requestId, timeoutMs }) },
        onReport,
      );
      return { reports };
    },
  };
}
