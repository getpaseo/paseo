import type { ForgeService } from "../../services/forge-service.js";
import { buildForkLocalBranchName } from "../../utils/change-request-checkout.js";

// A head the forge serves only as a pull ref of the base repository: nothing about its checkout
// is cross-repository, and the forge still does not trust it.
export function withUntrustedPullRefHead(forge: ForgeService): ForgeService {
  return {
    ...forge,
    buildPrLocalBranchName: ({ headRef, checkoutTarget }) =>
      buildForkLocalBranchName({ headRef, ...checkoutTarget }),
    getPullRequestCheckoutTarget: async ({ number }) => ({
      number,
      baseRefName: "main",
      headRefName: `refs/pull/${number}/head`,
      headOwnerLogin: null,
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
      headRefKind: "pull-ref",
      headTrust: { trusted: false, headRepository: "owner/repo" },
    }),
  };
}
