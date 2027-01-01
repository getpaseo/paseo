import { z, type ZodType } from "zod";

export interface PluginForgeSignInCommand {
  cli: string;
  command: string;
  hostnameFlag?: string;
}

export interface PluginForgeDefinition {
  id: string;
  displayName: string;
  changeRequestAbbrev: string;
  changeRequestNoun: string;
  changeRequestNumberPrefix: string;
  issueNumberPrefix: string;
  signIn: PluginForgeSignInCommand | null;
  cloudHosts?: readonly string[];
}

export type PluginForgeMergeMethod = "merge" | "squash" | "rebase";

export interface PluginForgeMergeCapability {
  directMergeReady: boolean;
  canEnableAutoMerge: boolean;
  autoMergeEnabled: boolean;
  canDisableAutoMerge: boolean;
  mergeBlockedByQueue: boolean;
  allowedMethods: PluginForgeMergeMethod[];
  preferredMethod: PluginForgeMergeMethod | null;
}

export type PluginForgeSpecificEnvelope = { forge: string } & Record<string, unknown>;

export interface PluginForgeFactsRegistration<
  TFacts extends PluginForgeSpecificEnvelope = PluginForgeSpecificEnvelope,
> {
  family: TFacts["forge"];
  schema: ZodType<TFacts>;
  deriveMergeCapability?(facts: TFacts): PluginForgeMergeCapability;
}

export interface PluginForgeFactsContribution {
  family: string;
  schema: ZodType;
  deriveMergeCapability?: (facts: unknown) => PluginForgeMergeCapability;
}

export interface PluginForgeLineAnchor {
  single: string;
  range?: string;
}

export const GITHUB_LINE_ANCHOR: PluginForgeLineAnchor = {
  single: "#L{start}",
  range: "#L{start}-L{end}",
};
export const GITLAB_LINE_ANCHOR: PluginForgeLineAnchor = {
  single: "#L{start}",
  range: "#L{start}-{end}",
};

export function renderForgeLineAnchor(
  anchor: PluginForgeLineAnchor,
  start: number,
  end?: number,
): string {
  const tpl = end !== undefined && end > start ? (anchor.range ?? anchor.single) : anchor.single;
  return tpl.replaceAll("{start}", String(start)).replaceAll("{end}", String(end ?? start));
}

export interface PluginForgeReferencePath {
  sigil?: "#" | "!";
  kind: "change_request" | "issue";
  infix: string;
}

export interface PluginForgeUrlGrammar {
  treeInfix: string;
  blobInfix: string;
  lineAnchor: PluginForgeLineAnchor;
  changeRequestChecksSuffix?: string;
  referencePaths?: readonly PluginForgeReferencePath[];
}

export interface PluginForgeSvgPathIcon {
  kind: "svg-path";
  viewBox: readonly [minX: number, minY: number, width: number, height: number];
  path: string;
}

export interface PluginForgeClientView {
  icon: PluginForgeSvgPathIcon;
  brandColor?: { light: string; dark: string } | null;
}

export interface PluginForgeSetupSurface {
  screenId: string;
}

export interface PluginForgeClientProviderContribution {
  definition: PluginForgeDefinition;
  facts?: PluginForgeFactsContribution;
  urlGrammar?: PluginForgeUrlGrammar;
  view?: PluginForgeClientView;
  setup?: PluginForgeSetupSurface;
}

export function defineForgeFacts<TFacts extends PluginForgeSpecificEnvelope>(
  registration: PluginForgeFactsRegistration<TFacts>,
): PluginForgeFactsContribution {
  return {
    family: registration.family,
    schema: registration.schema,
    ...(registration.deriveMergeCapability
      ? {
          deriveMergeCapability: (facts: unknown) =>
            registration.deriveMergeCapability?.(facts as TFacts) as PluginForgeMergeCapability,
        }
      : {}),
  };
}

export const defineForgeClientProvider = <D extends PluginForgeClientProviderContribution>(
  d: D,
): D => d;

export type ForgeSearchKind = "issue" | "change_request";
// COMPAT(githubSearchKind): added in v0.1.106, remove with legacy github_search_request RPC after 2026-12-28.
export type ForgeSearchRequestKind = ForgeSearchKind | "github-issue" | "github-pr" | "pr";

const PosInt = z.number().int().positive();
const Str = z.string();
const OptStr = Str.optional();
const NullStr = Str.nullable();
const NullOptStr = Str.nullable().optional();
const Num = z.number();
const Bool = z.boolean();

const IssueSummarySchema = z.object({
  number: PosInt,
  title: Str,
  url: Str,
  state: Str,
  body: NullStr,
  projectPath: OptStr,
  labels: z.array(Str),
  updatedAt: Str,
});
const PullRequestSummarySchema = IssueSummarySchema.extend({ baseRefName: Str, headRefName: Str });
const PullRequestCheckoutRefSchema = z.object({
  remoteName: OptStr,
  remoteUrl: OptStr,
  remoteRef: Str,
});
const ChangeRequestHeadTrustSchema = z.discriminatedUnion("trusted", [
  z.object({ trusted: z.literal(true) }),
  z.object({ trusted: z.literal(false), headRepository: Str }),
]);
const PullRequestCheckoutTargetSchema = z.object({
  number: PosInt,
  baseRefName: Str,
  headRefName: Str,
  checkoutRefs: z.array(PullRequestCheckoutRefSchema).optional(),
  headOwnerLogin: NullStr,
  preferredPushUrl: OptStr,
  headRepositorySshUrl: NullStr,
  headRepositoryUrl: NullStr,
  isCrossRepository: Bool,
  headRefKind: z.enum(["branch", "pull-ref"]).optional(),
  headTrust: ChangeRequestHeadTrustSchema.optional(),
});
const PullRequestCheckSchema = z.object({
  name: Str,
  status: z.enum(["pending", "success", "failure", "cancelled", "skipped"]),
  url: NullStr,
  workflow: OptStr,
  duration: OptStr,
  checkRunId: Num.optional(),
  workflowRunId: Num.optional(),
  traits: z.array(Str).optional(),
});
const ForgeAuthStateSchema = z.enum([
  "authenticated",
  "unauthenticated",
  "cli_missing",
  "no_remote",
  "error",
]);
const CurrentPullRequestStatusSchema = z.object({
  number: PosInt.optional(),
  repoOwner: OptStr,
  repoName: OptStr,
  projectPath: OptStr,
  url: Str,
  title: Str,
  state: Str,
  baseRefName: Str,
  headRefName: Str,
  headSha: OptStr,
  isMerged: Bool,
  isDraft: Bool.optional(),
  mergeable: z.enum(["MERGEABLE", "CONFLICTING", "UNKNOWN"]),
  checks: z.array(PullRequestCheckSchema),
  checksStatus: z.enum(["none", "pending", "success", "failure"]),
  reviewDecision: z.enum(["approved", "changes_requested", "pending"]).nullable(),
  forgeSpecific: z.object({ forge: Str }).catchall(z.unknown()).optional(),
});
const TimelineItemBase = z.object({
  id: Str,
  author: Str,
  authorUrl: NullStr,
  avatarUrl: NullStr,
  body: Str,
  createdAt: Num,
  url: Str,
});
const PullRequestTimelineCommentLocationSchema = z.object({
  path: Str,
  line: Num.optional(),
  startLine: Num.optional(),
  threadId: OptStr,
  isResolved: Bool.optional(),
  isOutdated: Bool.optional(),
});
const PullRequestTimelineItemSchema = z.discriminatedUnion("kind", [
  TimelineItemBase.extend({
    kind: z.literal("review"),
    reviewState: z.enum(["approved", "changes_requested", "commented"]),
  }),
  TimelineItemBase.extend({
    kind: z.literal("comment"),
    reviewId: OptStr,
    threadId: OptStr,
    threadIsResolved: Bool.optional(),
    location: PullRequestTimelineCommentLocationSchema.optional(),
  }),
]);
const PullRequestTimelineSchema = z.object({
  prNumber: Num,
  repoOwner: Str,
  repoName: Str,
  items: z.array(PullRequestTimelineItemSchema),
  truncated: Bool,
  error: z.object({ kind: z.enum(["not_found", "forbidden", "unknown"]), message: Str }).nullable(),
});
const PipelineStatus = z.enum([
  "success",
  "failed",
  "running",
  "pending",
  "canceled",
  "skipped",
  "manual",
  "created",
  "unknown",
]);
const PipelineJobSchema = z.object({
  id: Num,
  name: Str,
  stage: Str,
  status: PipelineStatus,
  rawStatus: Str,
  url: NullStr,
  allowFailure: Bool,
  durationSeconds: Num.nullable(),
});
const PipelineDetailsSchema = z.object({
  id: Num,
  status: PipelineStatus,
  rawStatus: Str,
  url: NullStr,
  ref: NullStr,
  sha: NullStr,
  stages: z.array(
    z.object({ name: Str, status: PipelineStatus, jobs: z.array(PipelineJobSchema) }),
  ),
});
const CheckDetailsSchema = z.object({
  checkRunId: Num,
  workflowRunId: Num.nullable().optional(),
  name: Str,
  status: NullOptStr,
  conclusion: NullOptStr,
  url: NullOptStr,
  detailsUrl: NullOptStr,
  output: z
    .object({ title: NullOptStr, summary: NullOptStr, text: NullOptStr })
    .nullable()
    .optional(),
  annotations: z.array(
    z.object({
      path: OptStr,
      startLine: Num.optional(),
      endLine: Num.optional(),
      annotationLevel: OptStr,
      message: OptStr,
      title: OptStr,
      rawDetails: OptStr,
    }),
  ),
  failedJobs: z.array(
    z.object({
      jobId: Num,
      name: Str,
      status: NullOptStr,
      conclusion: NullOptStr,
      url: NullOptStr,
      completedAt: OptStr,
      logTail: OptStr,
      logTruncated: Bool.optional(),
    }),
  ),
  truncated: Bool,
  pipeline: PipelineDetailsSchema.nullable().optional(),
});
const SearchResultSchema = z.object({
  items: z.array(
    z.object({
      kind: z.enum(["issue", "change_request"]),
      forge: OptStr,
      number: Num,
      title: Str,
      url: Str,
      state: Str,
      body: NullStr,
      labels: z.array(Str),
      projectPath: OptStr,
      baseRefName: NullOptStr,
      headRefName: NullOptStr,
      updatedAt: OptStr,
    }),
  ),
  featuresEnabled: Bool,
  authState: ForgeAuthStateSchema,
  githubFeaturesEnabled: Bool.optional(),
});
const PullRequestCreateResultSchema = z.object({ url: Str, number: PosInt });
const SuccessResultSchema = z.object({ success: z.literal(true) });

export type IssueSummary = z.infer<typeof IssueSummarySchema>;
export type PullRequestSummary = z.infer<typeof PullRequestSummarySchema>;
export type ChangeRequestHeadTrust = z.infer<typeof ChangeRequestHeadTrustSchema>;
export type PullRequestCheckoutRef = z.infer<typeof PullRequestCheckoutRefSchema>;
export type PullRequestCheckoutTarget = z.infer<typeof PullRequestCheckoutTargetSchema>;
export type PullRequestCheck = z.infer<typeof PullRequestCheckSchema>;
export type PullRequestCheckStatus = PullRequestCheck["status"];
export type ForgeAuthState = z.infer<typeof ForgeAuthStateSchema>;
export type ForgeSpecificStatusFacts = PluginForgeSpecificEnvelope;
export type CurrentPullRequestStatus = z.infer<typeof CurrentPullRequestStatusSchema>;
export type PullRequestChecksStatus = CurrentPullRequestStatus["checksStatus"];
export type PullRequestReviewDecision = CurrentPullRequestStatus["reviewDecision"];
export type PullRequestMergeable = CurrentPullRequestStatus["mergeable"];
export type PullRequestTimelineCommentLocation = z.infer<
  typeof PullRequestTimelineCommentLocationSchema
>;
export type PullRequestTimelineItem = z.infer<typeof PullRequestTimelineItemSchema>;
export type PullRequestTimelineReviewState = Extract<
  PullRequestTimelineItem,
  { kind: "review" }
>["reviewState"];
export type PullRequestTimeline = z.infer<typeof PullRequestTimelineSchema>;
export type PullRequestTimelineError = NonNullable<PullRequestTimeline["error"]>;
export type PullRequestTimelineErrorKind = PullRequestTimelineError["kind"];
export type PullRequestCreateResult = z.infer<typeof PullRequestCreateResultSchema>;
export type PullRequestMergeMethod = PluginForgeMergeMethod;
export type PipelineJobStatus = z.infer<typeof PipelineStatus>;
export type PipelineJob = z.infer<typeof PipelineJobSchema>;
export type PipelineDetails = z.infer<typeof PipelineDetailsSchema>;
export type PipelineStage = PipelineDetails["stages"][number];
export type CheckDetails = z.infer<typeof CheckDetailsSchema>;
export type CheckAnnotation = CheckDetails["annotations"][number];
export type CheckFailedJob = CheckDetails["failedJobs"][number];
export type SearchResult = z.infer<typeof SearchResultSchema>;
export type PullRequestMergeResult = z.infer<typeof SuccessResultSchema>;
export type PullRequestAutoMergeResult = PullRequestMergeResult;

export interface PullRequestCommandStatus {
  mergeable?: PullRequestMergeable;
  forgeSpecific?: ForgeSpecificStatusFacts;
}
export interface MergePullRequestOptions {
  cwd: string;
  prNumber: number;
  mergeMethod: PullRequestMergeMethod;
  status?: PullRequestCommandStatus | null;
}
export type EnablePullRequestAutoMergeOptions = MergePullRequestOptions;
export interface DisablePullRequestAutoMergeOptions {
  cwd: string;
  prNumber: number;
  status?: PullRequestCommandStatus | null;
}
export type ForgeReadOptions = { force?: false; reason?: string } | { force: true; reason: string };
export type ListPullRequestsOptions = {
  cwd: string;
  query?: string;
  limit?: number;
} & ForgeReadOptions;
export type ListIssuesOptions = ListPullRequestsOptions;
export type GetPullRequestOptions = { cwd: string; number: number } & ForgeReadOptions;
export type GetPullRequestTimelineOptions = {
  cwd: string;
  prNumber: number;
  repoOwner: string;
  repoName: string;
} & ForgeReadOptions;
export type GetCheckDetailsOptions = {
  cwd: string;
  repoOwner?: string;
  repoName?: string;
  checkRunId?: number;
  workflowRunId?: number;
  changeRequestNumber?: number;
} & ForgeReadOptions;
export type SearchIssuesAndPrsOptions = {
  cwd: string;
  query: string;
  limit?: number;
  kinds?: ForgeSearchRequestKind[];
} & ForgeReadOptions;
export interface CreatePullRequestOptions {
  cwd: string;
  title: string;
  head: string;
  base: string;
  body?: string;
}

export const PLUGIN_FORGE_SERVICE_METHODS = [
  "listPullRequests",
  "listIssues",
  "getPullRequest",
  "getPullRequestHeadRef",
  "getPullRequestCheckoutTarget",
  "defaultCheckoutRefs",
  "buildPrLocalBranchName",
  "getCurrentPullRequestStatus",
  "getPullRequestTimeline",
  "getCheckDetails",
  "searchIssuesAndPrs",
  "createPullRequest",
  "mergePullRequest",
  "enablePullRequestAutoMerge",
  "disablePullRequestAutoMerge",
  "isAuthenticated",
  "invalidate",
  "dispose",
] as const;

export type PluginForgeServiceMethod = (typeof PLUGIN_FORGE_SERVICE_METHODS)[number];

export const FORGE_RESULT_SCHEMAS: Record<PluginForgeServiceMethod | "probeHost", z.ZodType> = {
  listPullRequests: z.array(PullRequestSummarySchema),
  listIssues: z.array(IssueSummarySchema),
  getPullRequest: PullRequestSummarySchema,
  getPullRequestHeadRef: Str,
  getPullRequestCheckoutTarget: PullRequestCheckoutTargetSchema,
  defaultCheckoutRefs: z.array(PullRequestCheckoutRefSchema),
  buildPrLocalBranchName: OptStr,
  getCurrentPullRequestStatus: CurrentPullRequestStatusSchema.nullable(),
  getPullRequestTimeline: PullRequestTimelineSchema,
  getCheckDetails: CheckDetailsSchema,
  searchIssuesAndPrs: SearchResultSchema,
  createPullRequest: PullRequestCreateResultSchema,
  mergePullRequest: SuccessResultSchema,
  enablePullRequestAutoMerge: SuccessResultSchema,
  disablePullRequestAutoMerge: SuccessResultSchema,
  isAuthenticated: Bool,
  invalidate: z.undefined(),
  dispose: z.undefined(),
  probeHost: Bool,
};

export const OPTIONAL_FORGE_SERVICE_METHODS: ReadonlySet<PluginForgeServiceMethod> = new Set([
  "defaultCheckoutRefs",
  "buildPrLocalBranchName",
  "dispose",
]);

export interface PluginForgeServerService {
  listPullRequests(options: ListPullRequestsOptions): Promise<PullRequestSummary[]>;
  listIssues(options: ListIssuesOptions): Promise<IssueSummary[]>;
  getPullRequest(options: GetPullRequestOptions): Promise<PullRequestSummary>;
  getPullRequestHeadRef(options: GetPullRequestOptions): Promise<string>;
  getPullRequestCheckoutTarget(options: GetPullRequestOptions): Promise<PullRequestCheckoutTarget>;
  defaultCheckoutRefs?(params: {
    changeRequestNumber: number;
    headRef: string;
  }): PullRequestCheckoutRef[] | Promise<PullRequestCheckoutRef[]>;
  buildPrLocalBranchName?(params: {
    headRef: string;
    checkoutTarget: PullRequestCheckoutTarget;
  }): string | undefined | Promise<string | undefined>;
  supportsCrossRepoCheckoutWithoutRefs?: boolean;
  getCurrentPullRequestStatus(
    options: {
      cwd: string;
      headRef: string;
      headSha?: string;
      headRepositoryOwner?: string;
    } & ForgeReadOptions,
  ): Promise<CurrentPullRequestStatus | null>;
  getPullRequestTimeline(options: GetPullRequestTimelineOptions): Promise<PullRequestTimeline>;
  getCheckDetails(options: GetCheckDetailsOptions): Promise<CheckDetails>;
  searchIssuesAndPrs(options: SearchIssuesAndPrsOptions): Promise<SearchResult>;
  createPullRequest(options: CreatePullRequestOptions): Promise<PullRequestCreateResult>;
  mergePullRequest(options: MergePullRequestOptions): Promise<PullRequestMergeResult>;
  enablePullRequestAutoMerge(
    options: EnablePullRequestAutoMergeOptions,
  ): Promise<PullRequestAutoMergeResult>;
  disablePullRequestAutoMerge(
    options: DisablePullRequestAutoMergeOptions,
  ): Promise<PullRequestAutoMergeResult>;
  isAuthenticated(options: { cwd: string } & ForgeReadOptions): Promise<boolean>;
  authProbeCanThrow?: boolean;
  invalidate(options: { cwd: string }): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

export type ForgeService = PluginForgeServerService;

export interface PluginForgeServerProviderContribution {
  definition: PluginForgeDefinition;
  service: PluginForgeServerService;
  probeHost?: (host: string) => boolean | Promise<boolean>;
}

export interface PluginForgeServerProviderDescriptor {
  definition: PluginForgeDefinition;
  methods: PluginForgeServiceMethod[];
  authProbeCanThrow: boolean;
  supportsCrossRepoCheckoutWithoutRefs: boolean;
  hasProbeHost: boolean;
}

export const defineForgeServerProvider = <D extends PluginForgeServerProviderContribution>(
  d: D,
): D => d;

export function normalizeForgeSearchKinds(
  kinds: readonly ForgeSearchRequestKind[] | undefined,
): ForgeSearchKind[] {
  if (!kinds) return ["issue", "change_request"];
  // COMPAT(githubSearchKind): added in v0.1.106, remove with legacy github_search_request RPC after 2026-12-28.
  return kinds.map((k) => {
    if (k === "github-issue") return "issue";
    if (k === "github-pr" || k === "pr") return "change_request";
    return k;
  });
}

export function computeChecksStatus(checks: PullRequestCheck[]): PullRequestChecksStatus {
  if (checks.length === 0) return "none";
  if (checks.some((c) => c.status === "failure")) return "failure";
  if (checks.some((c) => c.status === "pending")) return "pending";
  return "success";
}

export const createUnavailableSearchResult = (
  authState: Exclude<ForgeAuthState, "authenticated">,
): SearchResult => ({ items: [], featuresEnabled: false, authState, githubFeaturesEnabled: false });

export function formatCheckDuration(
  startedAt?: string | null,
  completedAt?: string | null,
): string | undefined {
  const start = parseOptionalTime(startedAt);
  const end = parseOptionalTime(completedAt);
  if (start <= 0 || end <= start) return undefined;
  const seconds = Math.floor((end - start) / 1_000);
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

export function parseOptionalTime(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export const compareTimelineItems = (
  left: Pick<PullRequestTimelineItem, "createdAt" | "id">,
  right: Pick<PullRequestTimelineItem, "createdAt" | "id">,
): number => left.createdAt - right.createdAt || left.id.localeCompare(right.id);

export type PluginForgeErrorKind = "missing-cli" | "auth-failure" | "command-error";
export interface ForgeCommandFailureParams {
  args: string[];
  cwd: string;
  exitCode: number | null;
  stderr: string;
}

export class ForgeCliMissingError extends Error {
  readonly kind = "missing-cli" as const;
}

export class ForgeAuthenticationError extends Error {
  readonly kind = "auth-failure" as const;
  readonly stderr: string;
  constructor(message: string, params: { stderr: string }) {
    super(message);
    this.stderr = params.stderr;
    Object.defineProperty(this, "stderr", { enumerable: false });
  }
}

export class ForgeCommandError extends Error {
  readonly kind = "command-error" as const;
  readonly brand: string;
  readonly binary: string;
  readonly args: string[];
  readonly cwd: string;
  readonly exitCode: number | null;
  readonly stderr: string;
  constructor(
    label: { brand: string; binary: string; kind?: "cli" | "request" },
    params: ForgeCommandFailureParams,
  ) {
    super(
      label.kind === "request"
        ? `${label.brand} request failed: ${label.binary}`
        : `${label.brand} CLI command failed: ${label.binary}`,
    );
    this.brand = label.brand;
    this.binary = label.binary;
    this.args = [...params.args];
    this.cwd = params.cwd;
    this.exitCode = params.exitCode;
    this.stderr = params.stderr;
    for (const key of ["brand", "binary", "args", "cwd", "stderr"] as const) {
      Object.defineProperty(this, key, { enumerable: false });
    }
  }
}

export interface PluginForgeSerializedError {
  message: string;
  name?: string;
  kind?: PluginForgeErrorKind;
  stderr?: string;
  args?: string[];
  cwd?: string;
  exitCode?: number | null;
  brand?: string;
  binary?: string;
}
