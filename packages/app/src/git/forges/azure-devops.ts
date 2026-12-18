import { z } from "zod";
import {
  defineForgeFacts,
  type ClientForgeLogicModule,
  type MergeCapability,
} from "@/git/client-forge-module";
import {
  isAzureDevOpsHost,
  parseAzureDevOpsRemoteUrl,
} from "@getpaseo/protocol/azure-devops-remote";
import type { CheckoutPrMergeMethod } from "@getpaseo/protocol/messages";

/**
 * Azure DevOps reports a PR's merge facts as `mergeStatus` plus the reviewer
 * holding auto-complete. The adapter normalizes `mergeStatus` before it reaches
 * the wire, so the client trusts the neutral value directly.
 */
const AzureDevOpsMergeFactsSchema = z
  .object({
    forge: z.literal("azure-devops"),
    mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]).optional().default("UNKNOWN"),
    state: z.enum(["open", "merged", "closed"]).optional().default("open"),
    hasMerged: z.boolean().optional().default(false),
    autoCompleteEnabled: z.boolean().optional().default(false),
    autoCompleteStrategy: z.string().nullable().optional().default(null),
  })
  .passthrough();

type AzureDevOpsMergeFacts = z.infer<typeof AzureDevOpsMergeFactsSchema>;

const AZURE_DEVOPS_MERGE_METHODS: CheckoutPrMergeMethod[] = ["merge", "squash"];

function normalizeAzureDevOpsMergeMethod(value: string | null): CheckoutPrMergeMethod | null {
  switch (value) {
    case "squash":
      return "squash";
    case "noFastForward":
    case "rebaseMerge":
    case "rebaseFastForward":
      // Azure's rebase strategies still land one merge commit or a fast-forward;
      // both read as a plain merge to Paseo.
      return "merge";
    default:
      return null;
  }
}

function deriveAzureDevOpsMergeCapability(facts: AzureDevOpsMergeFacts): MergeCapability {
  const isOpen = facts.state === "open" && !facts.hasMerged;
  return {
    directMergeReady: isOpen && facts.mergeable === "MERGEABLE" && !facts.autoCompleteEnabled,
    // Azure has no first-class "auto-merge on green" toggle; `autoCompleteSetBy`
    // holds the PR for completion once every policy passes, which is the same
    // promise. Both enabling and disabling are supported.
    canEnableAutoMerge: isOpen && !facts.autoCompleteEnabled,
    autoMergeEnabled: facts.autoCompleteEnabled,
    canDisableAutoMerge: facts.autoCompleteEnabled,
    mergeBlockedByQueue: false,
    allowedMethods: AZURE_DEVOPS_MERGE_METHODS,
    preferredMethod: normalizeAzureDevOpsMergeMethod(facts.autoCompleteStrategy),
  };
}

/** Azure DevOps resolves a branch or file through the `version` query parameter, not a path segment. */
function encodeAzureDevOpsBranch(branch: string): string {
  return branch.split("/").map(encodeURIComponent).join("/");
}

export const azureDevOpsForgeLogic = {
  id: "azure-devops",
  // `dev.azure.com` and `ssh.dev.azure.com` are fixed cloud hosts in the
  // manifest; each organization also gets its own `{org}.visualstudio.com`
  // host, which only a predicate can match.
  recognizesRemoteHost: isAzureDevOpsHost,
  urlGrammar: {
    // Azure nests every repository under a project, so the browsable path is
    // not the clone URL's path; the parser recovers the canonical web path.
    resolveRepositoryWebLocation: (remoteUrl) => {
      const azure = parseAzureDevOpsRemoteUrl(remoteUrl);
      return azure ? { host: azure.host, repo: azure.webPath } : null;
    },
    // Azure serves `_git/{repo}?version=GB{branch}`; a `/_git/{branch}` path
    // segment (what a treeInfix would produce) does not exist.
    buildTreeSuffix: ({ branch }) => `?version=GB${encodeAzureDevOpsBranch(branch)}`,
    buildBlobSuffix: ({ branch, path, lineStart, lineEnd }) => {
      const encodedPath = path.split("/").map(encodeURIComponent).join("/");
      let suffix = `?path=/${encodedPath}&version=GB${encodeAzureDevOpsBranch(branch)}`;
      if (lineStart && lineStart > 0) {
        suffix += `&line=${lineStart}`;
        if (lineEnd && lineEnd > lineStart) {
          suffix += `&lineEnd=${lineEnd}`;
        }
      }
      return suffix;
    },
    referencePaths: [
      // Azure routes a PR by numeric id after its repository web path, and
      // writes the reference as `!123` (work items use `#`).
      { kind: "change_request", infix: "/pullrequest/", sigil: "!" },
      // Work items live under the project (`/{project}/_workitems/edit/{id}`),
      // not the repository path, so a repo-anchored infix would build a wrong
      // URL. Azure therefore has no `#N` link shorthand here.
    ],
  },
  facts: defineForgeFacts({
    family: "azure-devops",
    schema: AzureDevOpsMergeFactsSchema,
    deriveMergeCapability: deriveAzureDevOpsMergeCapability,
  }),
} satisfies ClientForgeLogicModule<AzureDevOpsMergeFacts>;
