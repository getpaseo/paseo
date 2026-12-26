import type { UsageReportEntry } from "@getpaseo/protocol/messages";
// The core module, not `daemon-client.js`: that one carries the strict codec, which lean entry
// points must not load.
import { supportsUsageReports } from "../daemon-client-core.js";
import type { DaemonClient } from "../daemon-client.js";
import { requireHostFeature } from "../host-features/index.js";
import type { PaseoRequestOptions } from "../request-options/index.js";

/** One account's usage as one source reports it. */
export type PaseoUsageReportEntry = UsageReportEntry;

interface PaseoUsageListBaseOptions extends PaseoRequestOptions {
  /** Ask the sources again instead of reading the host's cache. */
  forceRefresh?: boolean;
  /** Called with each report as it arrives, before the list resolves. */
  onReport?: (report: PaseoUsageReportEntry) => void;
}

/** `agentId` narrows to the accounts that agent runs on; `reportIds` to the reports you name. */
export type PaseoUsageListOptions = PaseoUsageListBaseOptions &
  ({ agentId?: string; reportIds?: never } | { agentId?: never; reportIds?: string[] });

export interface PaseoUsageActions {
  list(options?: PaseoUsageListOptions): Promise<{ reports: PaseoUsageReportEntry[] }>;
}

/** @package */
export function createUsageActions(client: DaemonClient): PaseoUsageActions {
  return {
    list: async (options = {}) => {
      const { agentId, reportIds, forceRefresh, onReport, requestId, timeoutMs } = options;
      // COMPAT(providerUsageList): added in v0.1.98, remove after 2027-03-26. Older hosts list
      // provider usage, which cannot be narrowed to an agent.
      if (agentId !== undefined || !supportsUsageReports(client.hostFeatures())) {
        requireHostFeature(client, "usageSources", "Update the host to see usage.");
      }
      const { reports } = await client.listUsageReports(
        { agentId, reportIds, forceRefresh, requestId, timeout: timeoutMs },
        onReport,
      );
      return { reports };
    },
  };
}
