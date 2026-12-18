import type { ForgeSpecificStatusFacts } from "./forge-service.js";

/**
 * Azure DevOps merge facts for the PR pane. Azure completes a pull request with
 * a merge strategy and can hold auto-complete on the PR (`autoCompleteSetBy`),
 * which the pane maps onto the neutral auto-merge capability.
 */
export interface AzureDevOpsStatusFacts {
  /** `mergeStatus` normalized to the neutral availability enum. */
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  /** `status` normalized: open / merged / closed. */
  state: "open" | "merged" | "closed";
  hasMerged: boolean;
  /** True while an `autoCompleteSetBy` identity holds the PR for auto-completion. */
  autoCompleteEnabled: boolean;
  /** The waiting auto-complete merge strategy, when one is set. */
  autoCompleteStrategy: string | null;
}

export type AzureDevOpsForgeSpecificStatusFacts = ForgeSpecificStatusFacts & {
  forge: "azure-devops";
} & AzureDevOpsStatusFacts;

export function isAzureDevOpsStatusFacts(
  facts: ForgeSpecificStatusFacts | null | undefined,
): facts is AzureDevOpsForgeSpecificStatusFacts {
  return facts?.forge === "azure-devops";
}
