import { z } from "zod";
import { CHECK_TRAIT_MANUAL, CHECK_TRAIT_WARNING } from "@getpaseo/protocol/check-traits";
import {
  isAzureDevOpsHost,
  parseAzureDevOpsRemoteUrl,
  type AzureDevOpsRemoteIdentity,
} from "@getpaseo/protocol/azure-devops-remote";
import {
  buildForkLocalBranchName,
  buildPullHeadCheckoutRefs,
} from "../utils/change-request-checkout.js";
import { findExecutable } from "../executable-resolution/executable-resolution.js";
import { runGitCommand } from "../utils/run-git-command.js";
import { execCommand } from "../utils/spawn.js";
import {
  defaultResolveRemoteUrl,
  ForgeAuthenticationError,
  ForgeCliMissingError,
  ForgeCommandError,
  type ForgeCommandFailureParams,
} from "./forge-cli-command.js";
import {
  computeChecksStatus,
  compareTimelineItems,
  createUnavailableSearchResult,
  normalizeForgeSearchKinds,
  parseOptionalTime,
} from "./forge-service.js";
import type {
  CheckDetails,
  CreatePullRequestOptions,
  CurrentPullRequestLookup,
  CurrentPullRequestStatus,
  DisablePullRequestAutoMergeOptions,
  EnablePullRequestAutoMergeOptions,
  ForgeReadOptions,
  ForgeService,
  GetCheckDetailsOptions,
  GetPullRequestOptions,
  GetPullRequestTimelineOptions,
  IssueSummary,
  ListIssuesOptions,
  ListPullRequestsOptions,
  MergePullRequestOptions,
  PullRequestCheck,
  PullRequestCheckoutRef,
  PullRequestCheckoutTarget,
  PullRequestCreateResult,
  PullRequestMergeResult,
  PullRequestSummary,
  PullRequestTimeline,
  PullRequestTimelineError,
  PullRequestTimelineErrorKind,
  PullRequestTimelineItem,
  SearchIssuesAndPrsOptions,
  SearchResult,
} from "./forge-service.js";
import type { AzureDevOpsForgeSpecificStatusFacts } from "./azure-devops-facts.js";

export const AZURE_DEVOPS_API_VERSION = "7.1";
/** Policy endpoints reject the released api-version and require a preview one. */
export const AZURE_DEVOPS_POLICY_API_VERSION = "7.1-preview";
/** Azure DevOps application id: the `--resource` for `az account get-access-token`. */
export const AZURE_DEVOPS_RESOURCE_ID = "499b84ac-1321-427f-aa17-267ca6975798";

const AZURE_DEVOPS_COMMAND_TIMEOUT_MS = 30_000;
// Azure DevOps resource tokens live one hour. Refresh this much early so no
// request starts with a token that expires mid-flight.
const TOKEN_LIFETIME_MS = 60 * 60_000;
const TOKEN_EXPIRY_SKEW_MS = 60_000;
// A signed-out `az` is stable for a poll cycle; don't respawn it every call.
const TOKEN_MISS_TTL_MS = 60_000;

const AZURE_DEVOPS_PAT_ENV_VARS = [
  "AZURE_DEVOPS_PAT",
  "AZURE_DEVOPS_EXT_PAT",
  "SYSTEM_ACCESSTOKEN",
];

const PR_LIST_PAGE_SIZE = 50;
const CURRENT_PR_LOOKUP_MAX_PAGES = 4;
const ISSUE_LIST_PAGE_SIZE = 50;
const TIMELINE_MAX_PAGES = 4;
const ISSUE_SEARCH_MAX_SCAN = 200;
const OPEN_PR_STATES = "active";

// Azure reviewer votes: 10 approved, 5 approved with suggestions, 0 no vote,
// -5 waiting for author, -10 rejected.
const VOTE_NO_VOTE = 0;
const VOTE_WAITING_FOR_AUTHOR = -5;
const VOTE_REJECTED = -10;
const APPROVED_VOTES = new Set([10, 5]);

export class AzureDevOpsCliMissingError extends ForgeCliMissingError {
  constructor() {
    super("Azure CLI (az) is not installed or not in PATH");
    this.name = "AzureDevOpsCliMissingError";
  }
}

export class AzureDevOpsAuthenticationError extends ForgeAuthenticationError {
  constructor(params: { stderr: string; message?: string }) {
    super(params.message ?? "Azure DevOps authentication failed", params);
    this.name = "AzureDevOpsAuthenticationError";
  }
}

export class AzureDevOpsCommandError extends ForgeCommandError {
  /** HTTP status when the failure came from the REST API, null for transport failures. */
  readonly statusCode: number | null;
  readonly url: string | null;
  /** Human-readable cause, surfaced in the message and on the timeline. */
  readonly reason: string;

  constructor(params: ForgeCommandFailureParams & { statusCode?: number | null; url?: string }) {
    super({ brand: "Azure DevOps", binary: "az" }, params);
    this.name = "AzureDevOpsCommandError";
    this.statusCode = params.statusCode ?? null;
    this.url = params.url ?? null;
    this.reason = params.stderr;
    // ForgeCommandError's default message names the argv; here a REST failure is
    // better explained by the API's own message.
    if (params.stderr) {
      Object.defineProperty(this, "message", { value: params.stderr, writable: true });
    }
  }
}

/**
 * A credential the adapter can send. There is no anonymous mode: speaking to a
 * remote-derived host without a credential is not something this adapter does.
 * Where a reverse/egress proxy injects the real credential, configure a
 * placeholder PAT (`AZURE_DEVOPS_PAT`); the proxy replaces the header on the
 * wire.
 */
export interface AzureDevOpsAuth {
  kind: "pat" | "bearer";
  header: string;
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>;

export interface AzureDevOpsServiceDependencies {
  /** Override global `fetch` (tests). */
  fetch?: FetchFn;
  /** Resolve the origin remote URL for a cwd. */
  resolveRemoteUrl?: (cwd: string) => Promise<string | null>;
  /** Read an env var (PAT lookup). Defaults to `process.env`. */
  readEnv?: (name: string) => string | undefined;
  /** Run a command; used for `az account get-access-token`. */
  runCommand?: (
    command: string,
    args: string[],
    config: { cwd: string; timeout: number },
  ) => Promise<{ stdout: string; stderr: string }>;
  /** Resolve the `az` binary path (null when absent). */
  resolveAzPath?: () => Promise<string | null>;
  /** Injectable clock (tests). */
  now?: () => number;
}

export interface CreateAzureDevOpsServiceOptions extends AzureDevOpsServiceDependencies {
  /** Current branch name, used when a check-details read carries no change-request number. */
  resolveCurrentBranch?: (cwd: string) => Promise<string | null>;
}

interface RawStatusResponse {
  status: number;
  ok: boolean;
  text: string;
  contentType: string | null;
}

interface AzureDevOpsRequestContext {
  identity: AzureDevOpsRemoteIdentity;
  cwd: string;
}

// ---------------------------------------------------------------------------
// Schemas: the subset of the Azure DevOps REST responses the adapter reads.
// ---------------------------------------------------------------------------

const AzureIdentityRefSchema = z
  .object({
    id: z.string().optional(),
    displayName: z.string().optional(),
    uniqueName: z.string().optional(),
    imageUrl: z.string().nullable().optional(),
    _links: z
      .object({ web: z.object({ href: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

type AzureIdentityRef = z.infer<typeof AzureIdentityRefSchema>;

const AzureRepositoryRefSchema = z
  .object({
    id: z.string().optional(),
    name: z.string(),
    project: z
      .object({ id: z.string().optional(), name: z.string().optional() })
      .passthrough()
      .optional(),
    webUrl: z.string().optional(),
    remoteUrl: z.string().optional(),
    sshUrl: z.string().optional(),
  })
  .passthrough();

const AzureReviewerSchema = z
  .object({
    vote: z.number().optional(),
    hasDeclined: z.boolean().optional(),
    isFlagged: z.boolean().optional(),
    // Azure flattens the reviewer's display name onto the vote object.
    displayName: z.string().optional(),
    uniqueName: z.string().optional(),
    identity: AzureIdentityRefSchema.optional(),
  })
  .passthrough();

type AzureReviewer = z.infer<typeof AzureReviewerSchema>;

const AzurePullRequestSchema = z
  .object({
    pullRequestId: z.number(),
    status: z.string().optional().default("active"),
    createdBy: AzureIdentityRefSchema.optional(),
    creationDate: z.string().optional(),
    closedDate: z.string().nullable().optional(),
    title: z.string().optional().default(""),
    description: z.string().nullable().optional(),
    isDraft: z.boolean().optional(),
    mergeStatus: z.string().optional(),
    lastMergeSourceCommit: z.object({ commitId: z.string().optional() }).passthrough().optional(),
    lastMergeTargetCommit: z.object({ commitId: z.string().optional() }).passthrough().optional(),
    sourceRefName: z.string().optional().default(""),
    targetRefName: z.string().optional().default(""),
    // Target repository. Azure names this `repository` (not `targetRepository`).
    repository: AzureRepositoryRefSchema.optional(),
    // Present only on a fork PR; carries the source repository.
    forkSource: z
      .object({
        repository: AzureRepositoryRefSchema.optional(),
        branch: z.string().optional(),
        isFork: z.boolean().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
    labels: z
      .array(z.object({ name: z.string() }).passthrough())
      .optional()
      .default([]),
    reviewers: z.array(AzureReviewerSchema).optional().default([]),
    autoCompleteSetBy: AzureIdentityRefSchema.nullable().optional(),
    completionOptions: z
      .object({ mergeStrategy: z.string().optional() })
      .passthrough()
      .nullable()
      .optional(),
    _links: z
      .object({ web: z.object({ href: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

type AzurePullRequest = z.infer<typeof AzurePullRequestSchema>;

const AzurePullRequestListSchema = z
  .object({ count: z.number().optional(), value: z.array(AzurePullRequestSchema) })
  .passthrough();

const AzureThreadCommentSchema = z
  .object({
    id: z.union([z.number(), z.string()]).optional(),
    parentCommentId: z.number().optional(),
    author: AzureIdentityRefSchema.optional(),
    content: z.string().nullable().optional(),
    commentType: z.string().optional(),
    publishedDate: z.string().optional(),
    lastUpdatedDate: z.string().optional(),
    isDeleted: z.boolean().optional(),
  })
  .passthrough();

const AzureThreadSchema = z
  .object({
    id: z.number(),
    status: z.string().optional(),
    publishedDate: z.string().optional(),
    lastUpdatedDate: z.string().optional(),
    comments: z.array(AzureThreadCommentSchema).optional().default([]),
    threadContext: z
      .object({
        filePath: z.string().optional(),
        rightFileStart: z.object({ line: z.number().optional() }).passthrough().optional(),
        rightFileEnd: z.object({ line: z.number().optional() }).passthrough().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const AzureThreadListSchema = z
  .object({ count: z.number().optional(), value: z.array(AzureThreadSchema) })
  .passthrough();

const AzurePrStatusSchema = z
  .object({
    id: z.number(),
    state: z.string().optional().default(""),
    description: z.string().optional(),
    context: z
      .object({ name: z.string().optional(), genre: z.string().optional() })
      .passthrough()
      .optional(),
    creationDate: z.string().optional(),
    updatedDate: z.string().optional(),
    targetUrl: z.string().nullable().optional(),
    details: z
      .object({
        jobId: z.string().optional(),
        stageName: z.string().optional(),
        phaseName: z.string().optional(),
      })
      .passthrough()
      .nullable()
      .optional(),
  })
  .passthrough();

const AzurePrStatusListSchema = z
  .object({ count: z.number().optional(), value: z.array(AzurePrStatusSchema) })
  .passthrough();

type AzurePrStatus = z.infer<typeof AzurePrStatusSchema>;

const AzurePolicyEvaluationSchema = z
  .object({
    evaluationId: z.string().optional(),
    status: z.string().optional().default(""),
    startedDate: z.string().optional(),
    completedDate: z.string().optional(),
    context: z.object({ buildId: z.string().optional() }).passthrough().nullable().optional(),
    configuration: z
      .object({
        isBlocking: z.boolean().optional(),
        isEnabled: z.boolean().optional(),
        type: z
          .object({ id: z.string().optional(), displayName: z.string().optional() })
          .passthrough()
          .optional(),
        settings: z
          .object({
            displayName: z.string().optional(),
            statusName: z.string().optional(),
            buildDefinitionId: z.number().optional(),
          })
          .passthrough()
          .nullable()
          .optional(),
      })
      .passthrough()
      .optional(),
  })
  .passthrough();

const AzurePolicyEvaluationListSchema = z
  .object({ count: z.number().optional(), value: z.array(AzurePolicyEvaluationSchema) })
  .passthrough();

type AzurePolicyEvaluation = z.infer<typeof AzurePolicyEvaluationSchema>;

const AzureWorkItemRefSchema = z.object({ id: z.number() }).passthrough();

const AzureWorkItemQueryResultSchema = z
  .object({ workItems: z.array(AzureWorkItemRefSchema).optional().default([]) })
  .passthrough();

const AzureWorkItemSchema = z
  .object({
    id: z.number(),
    url: z.string().optional(),
    fields: z.record(z.string(), z.unknown()).optional().default({}),
    _links: z
      .object({ html: z.object({ href: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

type AzureWorkItem = z.infer<typeof AzureWorkItemSchema>;

const AzureWorkItemBatchSchema = z
  .object({ count: z.number().optional(), value: z.array(AzureWorkItemSchema) })
  .passthrough();

const AzureRepositorySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    defaultBranch: z.string().nullable().optional(),
  })
  .passthrough();

const AzureBuildSchema = z
  .object({
    id: z.number(),
    buildNumber: z.string().optional(),
    status: z.string().optional(),
    result: z.string().nullable().optional(),
    startTime: z.string().optional(),
    finishTime: z.string().optional(),
    deleted: z.boolean().optional(),
    definition: z.object({ name: z.string().optional() }).passthrough().optional(),
    _links: z
      .object({ web: z.object({ href: z.string().optional() }).passthrough().optional() })
      .passthrough()
      .optional(),
  })
  .passthrough();

type AzureBuild = z.infer<typeof AzureBuildSchema>;

// ---------------------------------------------------------------------------
// Pure mapping helpers.
// ---------------------------------------------------------------------------

function identityLogin(identity: AzureIdentityRef | null | undefined): string | null {
  if (!identity) return null;
  return identity.displayName ?? identity.uniqueName ?? identity.id ?? null;
}

function identityUrl(identity: AzureIdentityRef | null | undefined): string | null {
  return identity?._links?.web?.href ?? null;
}

function identityAvatar(identity: AzureIdentityRef | null | undefined): string | null {
  return identity?.imageUrl ?? null;
}

function webHref(
  links: { web?: { href?: string } } | null | undefined,
  fallback: string | null,
): string | null {
  return links?.web?.href ?? fallback;
}

/** Map Azure PR status states (succeeded/error/pending/notApplicable) onto neutral checks. */
export function mapAzurePrStatusState(state: string): PullRequestCheck["status"] {
  switch (state.trim().toLowerCase()) {
    case "succeeded":
      return "success";
    case "failed":
    case "error":
      return "failure";
    case "notapplicable":
    case "notset":
      return "skipped";
    default:
      return "pending";
  }
}

/** Map a policy evaluation state onto neutral checks. Azure values are lowercase. */
export function mapAzurePolicyState(status: string): PullRequestCheck["status"] {
  switch (status.trim().toLowerCase()) {
    case "approved":
    case "succeeded":
      return "success";
    case "rejected":
      return "failure";
    case "notapplicable":
      return "skipped";
    default:
      return "pending";
  }
}

export function deriveReviewDecision(
  reviewers: readonly AzureReviewer[],
): CurrentPullRequestStatus["reviewDecision"] {
  const votes = reviewers
    .map((reviewer) =>
      reviewer.hasDeclined === true ? VOTE_REJECTED : (reviewer.vote ?? VOTE_NO_VOTE),
    )
    .filter((vote) => vote !== VOTE_NO_VOTE);
  if (votes.length === 0) {
    return null;
  }
  if (votes.some((vote) => vote === VOTE_REJECTED || vote === VOTE_WAITING_FOR_AUTHOR)) {
    return "changes_requested";
  }
  if (votes.some((vote) => APPROVED_VOTES.has(vote))) {
    return "approved";
  }
  return "pending";
}

export function mapAzureMergeStatus(
  mergeStatus: string | undefined,
): CurrentPullRequestStatus["mergeable"] {
  switch (mergeStatus?.toLowerCase()) {
    case "succeeded":
      return "MERGEABLE";
    case "conflicts":
      return "CONFLICTING";
    default:
      // notSet / queued / rejectedByPolicy / failure / blocked are "not
      // confirmably mergeable" rather than a known conflict.
      return "UNKNOWN";
  }
}

function mapPrState(
  state: string | undefined,
): Pick<AzureDevOpsForgeSpecificStatusFacts, "state" | "hasMerged"> {
  switch ((state ?? "active").toLowerCase()) {
    case "completed":
      return { state: "merged", hasMerged: true };
    case "abandoned":
      return { state: "closed", hasMerged: false };
    default:
      return { state: "open", hasMerged: false };
  }
}

function buildStatusFacts(pull: AzurePullRequest): AzureDevOpsForgeSpecificStatusFacts {
  const mappedState = mapPrState(pull.status);
  return {
    ...mappedState,
    forge: "azure-devops",
    mergeable: mapAzureMergeStatus(pull.mergeStatus),
    autoCompleteEnabled: pull.autoCompleteSetBy != null,
    autoCompleteStrategy: pull.completionOptions?.mergeStrategy ?? null,
  };
}

function stripRefsHeads(refName: string): string {
  return refName.replace(/^refs\/heads\//u, "");
}

/**
 * Fetch refs for a change-request checkout. A same-repository PR's head branch
 * lives on origin. A fork PR's branch lives in the source repository, so only
 * the PR's source clone URL can resolve it.
 */
function buildAzureCheckoutRefs(
  pull: AzurePullRequest,
  headRef: string,
  isCrossRepository: boolean,
): PullRequestCheckoutRef[] {
  if (!isCrossRepository) {
    return [{ remoteName: "origin", remoteRef: `refs/heads/${headRef}` }];
  }
  const forkUrl = pull.forkSource?.repository?.remoteUrl ?? pull.forkSource?.repository?.webUrl;
  if (!forkUrl) {
    return [];
  }
  return [{ remoteName: "origin", remoteRef: `refs/heads/${headRef}` }];
}

function stripProjectFromFilePath(filePath: string): string {
  // Thread contexts arrive as `/projectId/repoId/path/to/file.cs`.
  const segments = filePath.split("/").filter(Boolean);
  return segments.length > 2 ? segments.slice(2).join("/") : segments.join("/");
}

function requestUrl(
  identity: AzureDevOpsRemoteIdentity,
  path: string,
  query?: string,
  apiVersion: string = AZURE_DEVOPS_API_VERSION,
): string {
  const base = `${identity.apiBaseUrl}/${encodeURIComponent(identity.project)}/_apis/${path}`;
  const params = query ? `${query}&` : "";
  return `${base}?${params}api-version=${apiVersion}`;
}

function projectPath(identity: AzureDevOpsRemoteIdentity): string {
  return `${identity.organization}/${identity.project}`;
}

/** Map the adapter's neutral merge method onto Azure's completion merge strategy. */
export function toAzureMergeStrategy(mergeMethod: MergePullRequestOptions["mergeMethod"]): string {
  switch (mergeMethod) {
    case "squash":
      return "squash";
    case "rebase":
      // Azure has no rebase strategy; a rebase-then-merge is a fast-forward.
      return "rebaseMerge";
    default:
      return "noFastForward";
  }
}

function buildPullRequestSummary(
  pull: AzurePullRequest,
  identity: AzureDevOpsRemoteIdentity,
  targetUrl: string,
): PullRequestSummary {
  return {
    number: pull.pullRequestId,
    title: pull.title,
    url: webHref(pull._links, targetUrl) ?? targetUrl,
    state: mapPrState(pull.status).state,
    body: pull.description ?? null,
    projectPath: projectPath(identity),
    baseRefName: stripRefsHeads(pull.targetRefName),
    headRefName: stripRefsHeads(pull.sourceRefName),
    labels: pull.labels.map((label) => label.name),
    updatedAt: pull.closedDate ?? pull.creationDate ?? "",
  };
}

function buildPullRequestStatus(
  pull: AzurePullRequest,
  identity: AzureDevOpsRemoteIdentity,
  targetUrl: string,
  checks: PullRequestCheck[],
): CurrentPullRequestStatus {
  const mappedState = mapPrState(pull.status);
  return {
    number: pull.pullRequestId,
    repoOwner: identity.project,
    repoName: identity.repository,
    projectPath: projectPath(identity),
    url: webHref(pull._links, targetUrl) ?? targetUrl,
    title: pull.title,
    state: mappedState.state,
    baseRefName: stripRefsHeads(pull.targetRefName),
    headRefName: stripRefsHeads(pull.sourceRefName),
    headSha: pull.lastMergeSourceCommit?.commitId,
    isMerged: mappedState.hasMerged,
    isDraft: pull.isDraft === true,
    mergeable: mapAzureMergeStatus(pull.mergeStatus),
    checks,
    checksStatus: computeChecksStatus(checks),
    reviewDecision: deriveReviewDecision(pull.reviewers),
    forgeSpecific: buildStatusFacts(pull),
  };
}

function prStatusCheck(status: AzurePrStatus): PullRequestCheck {
  const mapped = mapAzurePrStatusState(status.state);
  const contextName = status.context?.name ?? "";
  const genre = status.context?.genre ?? "";
  // A third-party CI posts statuses under a `continuous-integration/...`
  // genre; a `build` genre status is Azure Pipelines' own build status, which
  // the adapter reports as the check's workflow group.
  const workflow =
    genre &&
    genre.toLowerCase() !== "build" &&
    !genre.toLowerCase().includes("continuous-integration")
      ? genre
      : undefined;
  return {
    name: status.description || contextName || `status-${status.id}`,
    status: mapped,
    url: status.targetUrl ?? null,
    ...(workflow ? { workflow } : {}),
    ...(mapped === "failure" && status.state.toLowerCase() === "error"
      ? { traits: [CHECK_TRAIT_WARNING] }
      : {}),
    checkRunId: status.id,
  };
}

function policyCheck(
  evaluation: AzurePolicyEvaluation,
  pull: AzurePullRequest,
  identity: AzureDevOpsRemoteIdentity,
): PullRequestCheck | null {
  const configuration = evaluation.configuration;
  if (!configuration || configuration.isEnabled === false) {
    return null;
  }
  const mapped = mapAzurePolicyState(evaluation.status);
  const name =
    configuration.settings?.displayName ??
    configuration.settings?.statusName ??
    configuration.type?.displayName ??
    evaluation.evaluationId ??
    "policy";
  const url = `${identity.webUrl}/pullrequest/${pull.pullRequestId}?_a=required`;
  const traits: string[] = [];
  // A non-blocking policy that did not pass is advisory, not a gate.
  if (configuration.isBlocking === false && mapped === "failure") {
    traits.push(CHECK_TRAIT_WARNING);
  }
  // `queued` custom policies require a reviewer action to move forward.
  if (mapped === "pending" && (evaluation.status ?? "").toLowerCase() === "queued") {
    traits.push(CHECK_TRAIT_MANUAL);
  }
  return {
    name,
    status: mapped,
    url,
    workflow: "policy",
    ...(traits.length > 0 ? { traits } : {}),
  };
}

function issueState(fields: Record<string, unknown>): string {
  const category = fields["System.StateCategory"];
  if (category === "Completed" || category === "Resolved" || category === "Removed") {
    return "closed";
  }
  return "open";
}

function issueLabels(fields: Record<string, unknown>): string[] {
  const value = fields["System.Tags"];
  if (typeof value !== "string") return [];
  return value
    .split(";")
    .map((tag) => tag.trim())
    .filter((tag) => tag.length > 0);
}

function workItemHtmlUrl(item: AzureWorkItem, identity: AzureDevOpsRemoteIdentity): string {
  return (
    item._links?.html?.href ??
    item.url ??
    `${identity.apiBaseUrl}/${encodeURIComponent(identity.project)}/_workitems/edit/${item.id}`
  );
}

function workItemToIssue(item: AzureWorkItem, identity: AzureDevOpsRemoteIdentity): IssueSummary {
  const fields = item.fields;
  const title = typeof fields["System.Title"] === "string" ? fields["System.Title"] : "";
  const body =
    [fields["System.Description"], fields["Microsoft.VSTS.Common.AcceptanceCriteria"]].find(
      (value): value is string => typeof value === "string" && value.trim().length > 0,
    ) ?? null;
  const updatedAt =
    (typeof fields["System.ChangedDate"] === "string" ? fields["System.ChangedDate"] : null) ??
    (typeof fields["System.CreatedDate"] === "string" ? fields["System.CreatedDate"] : null) ??
    "";
  return {
    number: item.id,
    title,
    url: workItemHtmlUrl(item, identity),
    state: issueState(fields),
    body,
    projectPath: projectPath(identity),
    labels: issueLabels(fields),
    updatedAt,
  };
}

function threadLineRange(
  lineStart: number | undefined,
  lineEnd: number | undefined,
): { line?: number; startLine?: number } {
  if (lineStart == null) return {};
  if (lineEnd != null && lineEnd > lineStart) return { startLine: lineStart, line: lineEnd };
  return { line: lineStart };
}

function threadToTimelineItems(
  thread: z.infer<typeof AzureThreadSchema>,
  pullRequestUrl: string,
): PullRequestTimelineItem[] {
  // System threads (deleted anchors, iteration changes) carry negative ids.
  if (thread.id < 0) return [];
  const isResolved = thread.status?.toLowerCase() === "fixed";
  const rawFilePath = thread.threadContext?.filePath;
  const filePath = rawFilePath ? stripProjectFromFilePath(rawFilePath) : undefined;
  const lineRange = threadLineRange(
    thread.threadContext?.rightFileStart?.line,
    thread.threadContext?.rightFileEnd?.line,
  );
  const threadId = `thread-${thread.id}`;
  const items: PullRequestTimelineItem[] = [];
  for (const comment of thread.comments) {
    const body = (comment.content ?? "").trim();
    // Azure records votes, reviewer additions and status changes as `system`
    // comments ("<user> voted 10"); they are events, not discussion.
    if (comment.commentType?.toLowerCase() === "system") continue;
    if (comment.isDeleted === true || body.length === 0) continue;
    const base = {
      id: `${threadId}-comment-${comment.id ?? "root"}`,
      author: identityLogin(comment.author) ?? "unknown",
      authorUrl: identityUrl(comment.author),
      avatarUrl: identityAvatar(comment.author),
      body,
      createdAt: parseOptionalTime(comment.publishedDate ?? thread.publishedDate),
      url: `${pullRequestUrl}?discussionId=${thread.id}`,
    };
    items.push(
      filePath
        ? {
            kind: "comment",
            ...base,
            threadId,
            threadIsResolved: isResolved,
            location: { path: filePath, ...lineRange, threadId, isResolved },
          }
        : { kind: "comment", ...base },
    );
  }
  return items;
}

function classifyTimelineStatus(status: number): PullRequestTimelineErrorKind {
  if (status === 404) return "not_found";
  if (status === 401 || status === 403) return "forbidden";
  return "unknown";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isHtml(contentType: string | null, body: string): boolean {
  if (contentType && /text\/html/i.test(contentType)) return true;
  return /^\s*(?:<!doctype html|<html)/iu.test(body);
}

// ---------------------------------------------------------------------------
// Default dependencies.
// ---------------------------------------------------------------------------

async function defaultResolveCurrentBranch(cwd: string): Promise<string | null> {
  try {
    const { stdout } = await runGitCommand(["branch", "--show-current"], { cwd });
    const branch = stdout.trim();
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

async function defaultRunCommand(
  command: string,
  args: string[],
  config: { cwd: string; timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  const { stdout, stderr } = await execCommand(command, args, {
    cwd: config.cwd,
    timeout: config.timeout,
    // execFile sends one signal at the deadline. A CLI can ignore SIGTERM.
    killSignal: "SIGKILL",
    maxBuffer: 10 * 1024 * 1024,
  });
  return { stdout, stderr };
}

async function resolveAzPath(): Promise<string | null> {
  return findExecutable("az");
}

// ---------------------------------------------------------------------------
// Host recognition (resolver).
// ---------------------------------------------------------------------------

/**
 * Azure DevOps has no self-hosted variant: every organization lives under
 * `dev.azure.com` or `{org}.visualstudio.com`, so host shape is the whole
 * answer and the probe never makes a network request.
 */
export async function probeAzureDevOpsHost(host: string): Promise<boolean> {
  return isAzureDevOpsHost(host);
}

// ---------------------------------------------------------------------------
// The adapter.
// ---------------------------------------------------------------------------

export function createAzureDevOpsService(
  options: CreateAzureDevOpsServiceOptions = {},
): ForgeService {
  const fetchFn: FetchFn = options.fetch ?? ((input, init) => fetch(input, init));
  const readEnv =
    options.readEnv ??
    ((name: string): string | undefined => {
      const value = process.env[name];
      return value && value.trim().length > 0 ? value : undefined;
    });
  const resolveRemoteUrl = options.resolveRemoteUrl ?? defaultResolveRemoteUrl;
  const resolveCurrentBranch = options.resolveCurrentBranch ?? defaultResolveCurrentBranch;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const resolveAz = options.resolveAzPath ?? resolveAzPath;
  const now = options.now ?? Date.now;

  let cachedToken: { value: string; expiresAt: number } | null = null;
  let tokenMissUntil = 0;

  const identityByCwd = new Map<string, Promise<AzureDevOpsRemoteIdentity | null>>();

  // -------------------------------------------------------------------------
  // Auth.
  // -------------------------------------------------------------------------

  function patFromEnv(): string | null {
    for (const name of AZURE_DEVOPS_PAT_ENV_VARS) {
      const value = readEnv(name);
      if (value) return value;
    }
    return null;
  }

  function patHeader(pat: string): string {
    return `Basic ${Buffer.from(`:${pat}`).toString("base64")}`;
  }

  /**
   * Access token from the signed-in Azure CLI, cached until shortly before it
   * expires. Throws when `az` is absent so the UI can offer the install hint,
   * and resolves null when `az` is present but signed out.
   */
  async function azAccessToken(cwd: string): Promise<string | null> {
    const nowMs = now();
    if (cachedToken && cachedToken.expiresAt - TOKEN_EXPIRY_SKEW_MS > nowMs) {
      return cachedToken.value;
    }
    if (tokenMissUntil > nowMs) {
      return null;
    }
    const azPath = await resolveAz();
    if (!azPath) {
      throw new AzureDevOpsCliMissingError();
    }
    try {
      const { stdout } = await runCommand(
        azPath,
        [
          "account",
          "get-access-token",
          "--resource",
          AZURE_DEVOPS_RESOURCE_ID,
          "--query",
          "accessToken",
          "-o",
          "tsv",
        ],
        { cwd, timeout: AZURE_DEVOPS_COMMAND_TIMEOUT_MS },
      );
      const token = stdout.trim();
      if (!token) {
        tokenMissUntil = nowMs + TOKEN_MISS_TTL_MS;
        return null;
      }
      cachedToken = { value: token, expiresAt: nowMs + TOKEN_LIFETIME_MS };
      tokenMissUntil = 0;
      return token;
    } catch {
      tokenMissUntil = nowMs + TOKEN_MISS_TTL_MS;
      return null;
    }
  }

  /**
   * Authorization header, resolved like the other forge CLIs: an env PAT first
   * (`AZURE_DEVOPS_PAT`, `AZURE_DEVOPS_EXT_PAT`, `SYSTEM_ACCESSTOKEN`), then an
   * `az` access token. Never anonymous — an adapter must not reach a
   * remote-derived host without a credential. A proxy that injects the real
   * token is configured with a placeholder PAT.
   */
  async function authHeader(cwd: string): Promise<string> {
    const pat = patFromEnv();
    if (pat) {
      return patHeader(pat);
    }
    const token = await azAccessToken(cwd);
    if (token) {
      return `Bearer ${token}`;
    }
    throw missingCredentialsError();
  }

  function missingCredentialsError(): AzureDevOpsAuthenticationError {
    return new AzureDevOpsAuthenticationError({
      message:
        "Azure DevOps credentials are not configured: run `az login`, or set AZURE_DEVOPS_PAT (a placeholder is fine when a proxy injects the real token)",
      stderr:
        "No Azure DevOps credentials: run `az login`, or set AZURE_DEVOPS_PAT (a placeholder is fine when a proxy injects the real token)",
    });
  }

  // -------------------------------------------------------------------------
  // Transport.
  // -------------------------------------------------------------------------

  async function rawRequest(url: string, init: RequestInit): Promise<RawStatusResponse> {
    const response = await fetchFn(url, init);
    const text = await response.text();
    const contentType = response.headers?.get?.("content-type") ?? null;
    return {
      status: response.status,
      ok: response.status >= 200 && response.status < 300,
      text,
      contentType,
    };
  }

  function parseJson<T>(
    ctx: AzureDevOpsRequestContext,
    schema: z.ZodType<T>,
    raw: RawStatusResponse,
    method: string,
    url: string,
  ): T {
    let data: unknown;
    try {
      data = raw.text.trim() ? JSON.parse(raw.text) : undefined;
    } catch {
      throw new AzureDevOpsCommandError({
        args: [method, url],
        cwd: ctx.cwd,
        exitCode: null,
        statusCode: raw.status,
        url,
        responseProblem: "invalid JSON",
        stderr: "Azure DevOps did not return valid JSON",
      });
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) {
      throw new AzureDevOpsCommandError({
        args: [method, url],
        cwd: ctx.cwd,
        exitCode: null,
        statusCode: raw.status,
        url,
        responseProblem: "unexpected response format",
        stderr: `Azure DevOps response did not match the expected schema: ${parsed.error.message}`,
      });
    }
    return parsed.data;
  }

  function authError(
    ctx: AzureDevOpsRequestContext,
    method: string,
    url: string,
    text: string,
  ): AzureDevOpsAuthenticationError {
    const detail = text.trim().slice(0, 200);
    return new AzureDevOpsAuthenticationError({
      stderr: `${method} ${url} (${ctx.cwd})${detail ? `: ${detail}` : ""}`,
    });
  }

  /**
   * Determine whether a non-2xx response means "not authenticated". A 401/403 is
   * unambiguous; a 203 that carries an HTML sign-in page is a reverse-proxy
   * interception rather than a real API answer.
   */
  function isAuthFailure(raw: RawStatusResponse): boolean {
    if (raw.status === 401 || raw.status === 403) return true;
    if (raw.status === 203 && isHtml(raw.contentType, raw.text)) return true;
    return false;
  }

  function throwNonOk(
    ctx: AzureDevOpsRequestContext,
    raw: RawStatusResponse,
    method: string,
    url: string,
  ): never {
    if (isAuthFailure(raw)) {
      throw authError(ctx, method, url, raw.text);
    }
    throw apiErrorFor(ctx, method, url, raw);
  }

  function apiErrorFor(
    ctx: AzureDevOpsRequestContext,
    method: string,
    url: string,
    raw: RawStatusResponse,
  ): AzureDevOpsCommandError {
    return new AzureDevOpsCommandError({
      args: [method, url],
      cwd: ctx.cwd,
      exitCode: raw.status,
      statusCode: raw.status,
      url,
      stderr: `Azure DevOps API returned HTTP ${raw.status}${summarizeErrorBody(raw.text)}`,
    });
  }

  async function requestJson<T>(
    ctx: AzureDevOpsRequestContext,
    schema: z.ZodType<T>,
    method: "GET" | "POST" | "PATCH" | "PUT",
    url: string,
    body?: unknown,
  ): Promise<T> {
    const authorization = await authHeader(ctx.cwd);
    const raw = await rawRequest(url, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: authorization,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!raw.ok) {
      throwNonOk(ctx, raw, method, url);
    }
    if (isHtml(raw.contentType, raw.text)) {
      throw authError(ctx, method, url, "response was an HTML sign-in page");
    }
    return parseJson(ctx, schema, raw, method, url);
  }

  /** Best-effort read: returns null instead of throwing on auth/HTTP failure. */
  async function requestJsonBestEffort<T>(
    ctx: AzureDevOpsRequestContext,
    schema: z.ZodType<T>,
    method: "GET" | "POST",
    url: string,
    body?: unknown,
  ): Promise<T | null> {
    try {
      return await requestJson(ctx, schema, method, url, body);
    } catch (error) {
      if (
        error instanceof AzureDevOpsAuthenticationError ||
        error instanceof AzureDevOpsCommandError
      ) {
        return null;
      }
      throw error;
    }
  }

  // -------------------------------------------------------------------------
  // Remote resolution.
  // -------------------------------------------------------------------------

  function resolveIdentityFromRemoteUrl(
    remoteUrl: string | null,
  ): AzureDevOpsRemoteIdentity | null {
    return remoteUrl ? parseAzureDevOpsRemoteUrl(remoteUrl) : null;
  }

  /**
   * Identity for a cwd. When the caller already resolved the origin remote (the
   * daemon passes it on `ForgeReadOptions.remoteUrl`), use it and skip the
   * `git config` spawn and the per-cwd cache entirely.
   */
  async function identityForCwd(
    cwd: string,
    providedRemoteUrl?: string | null,
  ): Promise<AzureDevOpsRemoteIdentity | null> {
    if (providedRemoteUrl !== undefined) {
      return resolveIdentityFromRemoteUrl(providedRemoteUrl);
    }
    const cached = identityByCwd.get(cwd);
    if (cached) return cached;
    const pending = resolveRemoteUrl(cwd)
      .then(resolveIdentityFromRemoteUrl)
      .catch(() => null);
    identityByCwd.set(cwd, pending);
    return pending;
  }

  async function requireIdentity(
    cwd: string,
    providedRemoteUrl?: string | null,
  ): Promise<AzureDevOpsRemoteIdentity> {
    const identity = await identityForCwd(cwd, providedRemoteUrl);
    if (!identity) {
      throw new AzureDevOpsCommandError({
        args: ["remote", "origin"],
        cwd,
        exitCode: null,
        stderr: `${cwd} has no Azure DevOps origin remote`,
      });
    }
    return identity;
  }

  function ctxFor(identity: AzureDevOpsRemoteIdentity, cwd: string): AzureDevOpsRequestContext {
    return { identity, cwd };
  }

  // -------------------------------------------------------------------------
  // Pull request endpoints.
  // -------------------------------------------------------------------------

  function pullRequestsUrl(
    identity: AzureDevOpsRemoteIdentity,
    query: Record<string, string | number | undefined>,
  ): string {
    const params = Object.entries(query)
      .filter(([, value]) => value !== undefined && value !== "")
      .map(([key, value]) => `${key}=${encodeURIComponent(String(value))}`)
      .join("&");
    return requestUrl(identity, "git/pullrequests", params);
  }

  async function readPullRequestPages(
    ctx: AzureDevOpsRequestContext,
    query: Record<string, string | number | undefined>,
    maxPages: number,
  ): Promise<AzurePullRequest[]> {
    const items: AzurePullRequest[] = [];
    let pages = 0;
    let skip = 0;
    while (pages < maxPages) {
      const page = await requestJson(
        ctx,
        AzurePullRequestListSchema,
        "GET",
        pullRequestsUrl(ctx.identity, { ...query, $top: PR_LIST_PAGE_SIZE, $skip: skip }),
      );
      items.push(...page.value);
      pages += 1;
      skip += page.value.length;
      if (page.value.length < PR_LIST_PAGE_SIZE) break;
    }
    return items;
  }

  function pullRequestWebUrl(identity: AzureDevOpsRemoteIdentity, number: number): string {
    // `webUrl` is the browsable repository root, which differs between
    // `dev.azure.com/{org}/...` and legacy `{org}.visualstudio.com/...` hosts.
    return `${identity.webUrl}/pullrequest/${number}`;
  }

  async function getPullRequestById(
    ctx: AzureDevOpsRequestContext,
    number: number,
  ): Promise<{ pull: AzurePullRequest; url: string }> {
    const url = requestUrl(
      ctx.identity,
      `git/repositories/${encodeURIComponent(ctx.identity.repository)}/pullRequests/${number}`,
    );
    const pull = await requestJson(ctx, AzurePullRequestSchema, "GET", url);
    return { pull, url: pullRequestWebUrl(ctx.identity, pull.pullRequestId) };
  }

  function matchesHeadRef(
    pull: AzurePullRequest,
    headRef: string,
    currentBranch: string | null,
  ): boolean {
    const sourceBranch = stripRefsHeads(pull.sourceRefName);
    if (sourceBranch === headRef) return true;
    return currentBranch != null && sourceBranch === currentBranch;
  }

  async function findCurrentPullRequest(
    input: CurrentPullRequestLookup & { remoteUrl?: string | null },
  ): Promise<{ pull: AzurePullRequest; identity: AzureDevOpsRemoteIdentity } | null> {
    // `remoteUrl` is the daemon's already-resolved origin; `pollRemoteUrl` is the
    // older per-poll variant. Prefer the former so the poll path spawns no git.
    const providedRemoteUrl = input.remoteUrl !== undefined ? input.remoteUrl : input.pollRemoteUrl;
    const identity = await identityForCwd(input.cwd, providedRemoteUrl);
    if (!identity) return null;
    const ctx = ctxFor(identity, input.cwd);
    const openPullRequests = await readPullRequestPages(
      ctx,
      { "searchCriteria.status": OPEN_PR_STATES },
      CURRENT_PR_LOOKUP_MAX_PAGES,
    );
    const openMatch = openPullRequests.find((pull) =>
      matchesHeadRef(pull, input.headRef, input.currentBranch ?? null),
    );
    if (openMatch) {
      return { pull: openMatch, identity };
    }
    // Closed requests can still match by the current checkout HEAD. A PR that
    // is already merged or abandoned at the same commit is the best signal that
    // the branch was closed out.
    const terminalMatch = await (async () => {
      const recent = await readPullRequestPages(
        ctx,
        { "searchCriteria.status": "all" },
        CURRENT_PR_LOOKUP_MAX_PAGES,
      );
      const byHead = recent.filter((pull) =>
        matchesHeadRef(pull, input.headRef, input.currentBranch ?? null),
      );
      if (byHead.length === 0) return null;
      const headSha = input.headSha;
      if (headSha) {
        const exact = byHead.find((pull) => pull.lastMergeSourceCommit?.commitId === headSha);
        if (exact) return exact;
      }
      return byHead[0] ?? null;
    })();
    if (terminalMatch) {
      return { pull: terminalMatch, identity };
    }
    return null;
  }

  async function readPullRequestChecks(
    ctx: AzureDevOpsRequestContext,
    pull: AzurePullRequest,
  ): Promise<PullRequestCheck[]> {
    const statuses = await readPrStatuses(ctx, pull);
    const policies = await readPolicyEvaluations(ctx, pull);
    const checks: PullRequestCheck[] = statuses.map(prStatusCheck);
    for (const evaluation of policies) {
      const check = policyCheck(evaluation, pull, ctx.identity);
      if (check) checks.push(check);
    }
    return checks;
  }

  async function readPrStatuses(
    ctx: AzureDevOpsRequestContext,
    pull: AzurePullRequest,
  ): Promise<AzurePrStatus[]> {
    const url = requestUrl(
      ctx.identity,
      `git/repositories/${encodeURIComponent(ctx.identity.repository)}/pullRequests/${pull.pullRequestId}/statuses`,
    );
    const result = await requestJsonBestEffort(ctx, AzurePrStatusListSchema, "GET", url);
    return result?.value ?? [];
  }

  /**
   * Policy evaluations are addressed by the pull request's CodeReview artifact
   * URI (`vstfs:///CodeReview/CodeReviewId/{projectId}/{prId}`), not by commit
   * SHA, and the endpoint only answers on a preview api-version. Slashes in the
   * artifact must stay literal; percent-encoding them is read back as a
   * malformed URI.
   */
  function codeReviewArtifactId(pull: AzurePullRequest): string | null {
    const projectId = pull.repository?.project?.id;
    if (!projectId) return null;
    return `vstfs:///CodeReview/CodeReviewId/${projectId}/${pull.pullRequestId}`;
  }

  async function readPolicyEvaluations(
    ctx: AzureDevOpsRequestContext,
    pull: AzurePullRequest,
  ): Promise<AzurePolicyEvaluation[]> {
    const artifactId = codeReviewArtifactId(pull);
    if (!artifactId) return [];
    const url = requestUrl(
      ctx.identity,
      "policy/evaluations",
      `artifactId=${artifactId}`,
      AZURE_DEVOPS_POLICY_API_VERSION,
    );
    const result = await requestJsonBestEffort(ctx, AzurePolicyEvaluationListSchema, "GET", url);
    return result?.value ?? [];
  }

  // -------------------------------------------------------------------------
  // Work items (Boards).
  // -------------------------------------------------------------------------

  async function runWorkItemQuery(
    ctx: AzureDevOpsRequestContext,
    query: string,
  ): Promise<number[]> {
    const url = requestUrl(ctx.identity, "wit/wiql");
    const result = await requestJsonBestEffort(ctx, AzureWorkItemQueryResultSchema, "POST", url, {
      query,
    });
    return result?.workItems.map((item) => item.id) ?? [];
  }

  async function readWorkItems(
    ctx: AzureDevOpsRequestContext,
    ids: number[],
  ): Promise<AzureWorkItem[]> {
    if (ids.length === 0) return [];
    const url = requestUrl(ctx.identity, "wit/workitemsbatch");
    const result = await requestJsonBestEffort(ctx, AzureWorkItemBatchSchema, "POST", url, {
      ids,
      $expand: "All",
      errorPolicy: "omit",
    });
    return result?.value ?? [];
  }

  /**
   * WIQL text needs single quotes escaped. The macro `@project` scopes the query
   * to the repository's project without needing its id.
   */
  function quoteWiql(value: string): string {
    return `'${value.replace(/'/g, "''")}'`;
  }

  async function loadOpenWorkItems(
    ctx: AzureDevOpsRequestContext,
    limit: number,
  ): Promise<IssueSummary[]> {
    const top = Math.max(1, Math.min(limit || ISSUE_LIST_PAGE_SIZE, ISSUE_LIST_PAGE_SIZE));
    const query = [
      "SELECT [System.Id]",
      "FROM WorkItems",
      "WHERE [System.TeamProject] = @project",
      "AND [System.State] <> 'Removed'",
      "ORDER BY [System.ChangedDate] DESC",
    ].join("\n");
    const ids = (await runWorkItemQuery(ctx, query)).slice(0, top);
    const items = await readWorkItems(ctx, ids);
    return items.map((item) => workItemToIssue(item, ctx.identity));
  }

  async function searchWorkItems(
    ctx: AzureDevOpsRequestContext,
    queryText: string,
    limit: number,
  ): Promise<IssueSummary[]> {
    const top = Math.max(1, Math.min(limit || ISSUE_LIST_PAGE_SIZE, ISSUE_LIST_PAGE_SIZE));
    const needle = queryText.trim();
    const search = needle
      ? `AND ([System.Title] CONTAINS ${quoteWiql(needle)} OR [System.Description] CONTAINS ${quoteWiql(needle)})`
      : "";
    const query = [
      "SELECT [System.Id]",
      "FROM WorkItems",
      "WHERE [System.TeamProject] = @project",
      "AND [System.State] <> 'Removed'",
      search,
      "ORDER BY [System.ChangedDate] DESC",
    ]
      .filter((line) => line.length > 0)
      .join("\n");
    const ids = (await runWorkItemQuery(ctx, query)).slice(0, Math.min(top, ISSUE_SEARCH_MAX_SCAN));
    const items = await readWorkItems(ctx, ids);
    return items.map((item) => workItemToIssue(item, ctx.identity));
  }

  // -------------------------------------------------------------------------
  // Search / issues auth degradation.
  // -------------------------------------------------------------------------

  function isAuthDegradable(error: unknown): boolean {
    return (
      error instanceof AzureDevOpsAuthenticationError || error instanceof AzureDevOpsCliMissingError
    );
  }

  function unavailableSearchAuthState(
    results: PromiseSettledResult<unknown>[],
  ): { authState: "unauthenticated" | "cli_missing" } | null {
    const rejected = results.filter(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    // Only degrade when every requested half failed on auth, matching the other
    // adapters: a single non-auth failure is a real error for the caller.
    if (rejected.length === 0 || !rejected.every((result) => isAuthDegradable(result.reason))) {
      return null;
    }
    return { authState: "unauthenticated" as const };
  }

  function toSearchItems(input: {
    issues: IssueSummary[] | null;
    pulls: PullRequestSummary[] | null;
  }): SearchResult["items"] {
    const items: SearchResult["items"] = [];
    for (const issue of input.issues ?? []) {
      items.push({
        kind: "issue",
        number: issue.number,
        title: issue.title,
        url: issue.url,
        state: issue.state,
        body: issue.body,
        labels: issue.labels,
        ...(issue.projectPath ? { projectPath: issue.projectPath } : {}),
        baseRefName: null,
        headRefName: null,
        updatedAt: issue.updatedAt,
      });
    }
    for (const pull of input.pulls ?? []) {
      items.push({
        kind: "change_request",
        number: pull.number,
        title: pull.title,
        url: pull.url,
        state: pull.state,
        body: pull.body,
        labels: pull.labels,
        ...(pull.projectPath ? { projectPath: pull.projectPath } : {}),
        baseRefName: pull.baseRefName,
        headRefName: pull.headRefName,
        updatedAt: pull.updatedAt,
      });
    }
    items.sort(
      (left, right) => parseOptionalTime(right.updatedAt) - parseOptionalTime(left.updatedAt),
    );
    return items;
  }

  // -------------------------------------------------------------------------
  // Check details (statuses + build runs).
  // -------------------------------------------------------------------------

  function statusToCheckDetails(status: AzurePrStatus): CheckDetails {
    return {
      checkRunId: status.id,
      name: status.description || status.context?.name || `status-${status.id}`,
      status: status.state,
      conclusion: mapAzurePrStatusState(status.state),
      url: status.targetUrl ?? null,
      detailsUrl: status.targetUrl ?? null,
      output:
        status.description != null
          ? { title: status.context?.name ?? null, summary: status.description, text: null }
          : null,
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
  }

  function policyToCheckDetails(
    evaluation: AzurePolicyEvaluation,
    checkRunId: number,
  ): CheckDetails {
    return {
      checkRunId,
      name:
        evaluation.configuration?.settings?.displayName ??
        evaluation.configuration?.type?.displayName ??
        evaluation.evaluationId ??
        "policy",
      status: evaluation.status,
      conclusion: mapAzurePolicyState(evaluation.status),
      url: null,
      detailsUrl: null,
      output: null,
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
  }

  function findPolicyForCheck(
    policies: AzurePolicyEvaluation[],
    checkRunId: number | undefined,
  ): AzurePolicyEvaluation | undefined {
    if (checkRunId === undefined) return undefined;
    return policies.find(
      (evaluation) =>
        evaluation.evaluationId === String(checkRunId) ||
        evaluation.configuration?.settings?.buildDefinitionId === checkRunId,
    );
  }

  function resolveBuildId(
    request: GetCheckDetailsOptions,
    policy: AzurePolicyEvaluation | undefined,
  ): number | undefined {
    if (request.workflowRunId !== undefined) return request.workflowRunId;
    if (policy?.context?.buildId) {
      const parsed = Number(policy.context.buildId);
      return Number.isFinite(parsed) ? parsed : undefined;
    }
    return request.checkRunId;
  }

  async function readCheckDetails(
    ctx: AzureDevOpsRequestContext,
    request: GetCheckDetailsOptions,
    resolvePull: () => Promise<{ pull: AzurePullRequest }>,
  ): Promise<CheckDetails> {
    const { pull } = await resolvePull();
    const statuses = await readPrStatuses(ctx, pull);
    const statusMatch =
      request.checkRunId === undefined
        ? undefined
        : statuses.find((status) => status.id === request.checkRunId);
    if (statusMatch) {
      return statusToCheckDetails(statusMatch);
    }

    const policies = await readPolicyEvaluations(ctx, pull);
    const policyMatch = findPolicyForCheck(policies, request.checkRunId);
    const buildId = resolveBuildId(request, policyMatch);
    if (buildId !== undefined) {
      const build = await readBuildBestEffort(ctx, buildId);
      if (build) {
        return buildToCheckDetails(build, policyMatch?.status);
      }
    }
    if (policyMatch) {
      return policyToCheckDetails(policyMatch, request.checkRunId ?? 0);
    }
    throw new AzureDevOpsCommandError({
      args: ["GET", `check ${request.checkRunId ?? request.workflowRunId}`],
      cwd: ctx.cwd,
      exitCode: null,
      stderr: `Azure DevOps check ${request.checkRunId ?? request.workflowRunId} was not found`,
    });
  }

  async function readBuildBestEffort(
    ctx: AzureDevOpsRequestContext,
    buildId: number,
  ): Promise<AzureBuild | null> {
    const url = requestUrl(ctx.identity, `build/builds/${buildId}`);
    try {
      const authorization = await authHeader(ctx.cwd).catch((): null => null);
      if (!authorization) return null;
      const raw = await rawRequest(url, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: authorization },
      });
      if (!raw.ok) return null;
      return parseJson(ctx, AzureBuildSchema, raw, "GET", url);
    } catch {
      return null;
    }
  }

  function buildToCheckDetails(build: AzureBuild, policyStatus: string | undefined): CheckDetails {
    const conclusion = mapBuildResult(build.status, build.result);
    return {
      checkRunId: build.id,
      workflowRunId: build.id,
      name: build.definition?.name ?? build.buildNumber ?? `build-${build.id}`,
      status: build.status ?? null,
      conclusion,
      url: webHref(build._links, null),
      detailsUrl: webHref(build._links, null),
      output: {
        title: build.definition?.name ?? null,
        summary: [build.buildNumber, policyStatus].filter(Boolean).join(" ") || null,
        text: null,
      },
      annotations: [],
      failedJobs: [],
      truncated: false,
    };
  }

  function mapBuildResult(
    status: string | undefined,
    result: string | null | undefined,
  ): PullRequestCheck["status"] {
    switch ((result ?? "").toLowerCase()) {
      case "succeeded":
        return "success";
      case "failed":
      case "partiallysucceeded":
        return "failure";
      case "canceled":
        return "cancelled";
      default:
        return (status ?? "").toLowerCase() === "completed" ? "skipped" : "pending";
    }
  }

  // -------------------------------------------------------------------------
  // Create / merge / auto-complete.
  // -------------------------------------------------------------------------

  async function createPullRequest(
    input: CreatePullRequestOptions,
  ): Promise<PullRequestCreateResult> {
    const identity = await requireIdentity(input.cwd);
    const ctx = ctxFor(identity, input.cwd);
    // Azure rejects a PR whose source and target are the same branch, which is
    // exactly the default-branch case; fail with a readable message first.
    const repository = await requestJsonBestEffort(
      ctx,
      AzureRepositorySchema,
      "GET",
      requestUrl(identity, `git/repositories/${encodeURIComponent(identity.repository)}`),
    );
    const defaultBranch = repository?.defaultBranch
      ? stripRefsHeads(repository.defaultBranch)
      : null;
    if (defaultBranch && input.base === defaultBranch && input.head === defaultBranch) {
      throw new AzureDevOpsCommandError({
        args: ["POST", "pullrequests"],
        cwd: input.cwd,
        exitCode: null,
        stderr: `Cannot open a pull request from the default branch ${defaultBranch}`,
      });
    }
    const url = requestUrl(
      identity,
      `git/repositories/${encodeURIComponent(identity.repository)}/pullRequests`,
    );
    const pull = await requestJson(ctx, AzurePullRequestSchema, "POST", url, {
      sourceRefName: `refs/heads/${input.head}`,
      targetRefName: `refs/heads/${input.base}`,
      title: input.title,
      ...(input.body ? { description: input.body } : {}),
    });
    return {
      url: pullRequestWebUrl(identity, pull.pullRequestId),
      number: pull.pullRequestId,
    };
  }

  async function mergePullRequest(input: MergePullRequestOptions): Promise<PullRequestMergeResult> {
    const identity = await requireIdentity(input.cwd);
    const ctx = ctxFor(identity, input.cwd);
    const { pull } = await getPullRequestById(ctx, input.prNumber);
    if (pull.isDraft === true) {
      throw new AzureDevOpsCommandError({
        args: ["PATCH", "pullrequests"],
        cwd: input.cwd,
        exitCode: null,
        stderr: "This pull request is a draft",
      });
    }
    if (mapPrState(pull.status).state !== "open") {
      throw new AzureDevOpsCommandError({
        args: ["PATCH", "pullrequests"],
        cwd: input.cwd,
        exitCode: null,
        stderr: `This pull request is already ${mapPrState(pull.status).state}`,
      });
    }
    if (mapAzureMergeStatus(pull.mergeStatus) === "CONFLICTING") {
      throw new AzureDevOpsCommandError({
        args: ["PATCH", "pullrequests"],
        cwd: input.cwd,
        exitCode: null,
        stderr: "Azure DevOps reports merge conflicts on this pull request",
      });
    }
    const url = requestUrl(
      identity,
      `git/repositories/${encodeURIComponent(identity.repository)}/pullRequests/${pull.pullRequestId}`,
    );
    await requestJson(ctx, AzurePullRequestSchema, "PATCH", url, {
      status: "completed",
      lastMergeSourceCommit: { commitId: pull.lastMergeSourceCommit?.commitId },
      completionOptions: {
        // `mergeStrategy` alone selects the strategy; Azure has no separate
        // squash flag.
        mergeStrategy: toAzureMergeStrategy(input.mergeMethod),
        deleteSourceBranch: false,
      },
    });
    return { success: true };
  }

  async function setAutoComplete(
    input: EnablePullRequestAutoMergeOptions | DisablePullRequestAutoMergeOptions,
    enabled: boolean,
  ): Promise<{ success: true }> {
    const identity = await requireIdentity(input.cwd);
    const ctx = ctxFor(identity, input.cwd);
    const { pull } = await getPullRequestById(ctx, input.prNumber);
    if (mapPrState(pull.status).state !== "open") {
      throw new AzureDevOpsCommandError({
        args: ["PATCH", "pullrequests"],
        cwd: input.cwd,
        exitCode: null,
        stderr: `This pull request is already ${mapPrState(pull.status).state}`,
      });
    }
    const url = requestUrl(
      identity,
      `git/repositories/${encodeURIComponent(identity.repository)}/pullRequests/${pull.pullRequestId}`,
    );
    if (enabled) {
      const mergeMethod = "mergeMethod" in input ? input.mergeMethod : "merge";
      await requestJson(ctx, AzurePullRequestSchema, "PATCH", url, {
        // `@me` is the authenticated identity holding the auto-complete.
        autoCompleteSetBy: { id: "@me" },
        completionOptions: { mergeStrategy: toAzureMergeStrategy(mergeMethod) },
      });
    } else {
      // Clearing auto-complete requires nulling the identity on the PR.
      await requestJson(ctx, AzurePullRequestSchema, "PATCH", url, {
        autoCompleteSetBy: null,
      });
    }
    return { success: true };
  }

  // -------------------------------------------------------------------------
  // Public service.
  // -------------------------------------------------------------------------

  return {
    async listPullRequests(input: ListPullRequestsOptions): Promise<PullRequestSummary[]> {
      const identity = await requireIdentity(input.cwd, input.remoteUrl);
      const ctx = ctxFor(identity, input.cwd);
      const pulls = await readPullRequestPages(
        ctx,
        { "searchCriteria.status": OPEN_PR_STATES },
        CURRENT_PR_LOOKUP_MAX_PAGES,
      );
      const query = input.query?.trim().toLowerCase();
      const filtered = query
        ? pulls.filter((pull) => pull.title.toLowerCase().includes(query))
        : pulls;
      const limited = typeof input.limit === "number" ? filtered.slice(0, input.limit) : filtered;
      return limited.map((pull) =>
        buildPullRequestSummary(pull, identity, pullRequestWebUrl(identity, pull.pullRequestId)),
      );
    },

    async getPullRequest(input: GetPullRequestOptions): Promise<PullRequestSummary> {
      const identity = await requireIdentity(input.cwd, input.remoteUrl);
      const ctx = ctxFor(identity, input.cwd);
      const { pull, url } = await getPullRequestById(ctx, input.number);
      return buildPullRequestSummary(pull, identity, url);
    },

    async getPullRequestHeadRef(input: GetPullRequestOptions): Promise<string> {
      const summary = await this.getPullRequest(input);
      return summary.headRefName;
    },

    async getPullRequestCheckoutTarget(
      input: GetPullRequestOptions,
    ): Promise<PullRequestCheckoutTarget> {
      const identity = await requireIdentity(input.cwd, input.remoteUrl);
      const ctx = ctxFor(identity, input.cwd);
      const { pull } = await getPullRequestById(ctx, input.number);
      const headRef = stripRefsHeads(pull.sourceRefName);
      const forkRepository = pull.forkSource?.repository;
      const isCrossRepository = forkRepository != null;
      // Azure's refs/pull/{N}/merge is a merge commit; the source branch is the
      // real head. Cross-repository heads need their own remote, and Azure
      // exposes the source repo's clone URLs on the PR.
      const checkoutRefs = buildAzureCheckoutRefs(pull, headRef, isCrossRepository);
      return {
        number: pull.pullRequestId,
        baseRefName: stripRefsHeads(pull.targetRefName),
        headRefName: headRef,
        checkoutRefs,
        headOwnerLogin: pull.createdBy ? identityLogin(pull.createdBy) : null,
        headRepositorySshUrl: forkRepository?.sshUrl ?? null,
        headRepositoryUrl: forkRepository?.webUrl ?? forkRepository?.remoteUrl ?? null,
        isCrossRepository,
      };
    },

    defaultCheckoutRefs({ changeRequestNumber }) {
      // Azure publishes refs/pull/{N}/head as a fetchable ref on the target repo.
      return buildPullHeadCheckoutRefs(changeRequestNumber);
    },

    buildPrLocalBranchName({ headRef, checkoutTarget }) {
      return buildForkLocalBranchName({ headRef, ...checkoutTarget });
    },

    supportsCrossRepoCheckoutWithoutRefs: false,

    async getCurrentPullRequestStatus(
      input: CurrentPullRequestLookup & ForgeReadOptions,
    ): Promise<CurrentPullRequestStatus | null> {
      const match = await findCurrentPullRequest(input);
      if (!match) {
        return null;
      }
      const ctx = ctxFor(match.identity, input.cwd);
      const checks = await readPullRequestChecks(ctx, match.pull);
      return buildPullRequestStatus(
        match.pull,
        match.identity,
        pullRequestWebUrl(match.identity, match.pull.pullRequestId),
        checks,
      );
    },

    async getPullRequestTimeline(
      input: GetPullRequestTimelineOptions,
    ): Promise<PullRequestTimeline> {
      const identity = await requireIdentity(input.cwd, input.remoteUrl);
      const errorIdentity = {
        prNumber: input.prNumber,
        repoOwner: input.repoOwner,
        repoName: input.repoName,
      };
      const ctx = ctxFor(identity, input.cwd);
      const pullRequestUrl = pullRequestWebUrl(identity, input.prNumber);
      try {
        const items: PullRequestTimelineItem[] = [];
        let truncated = false;
        let skip = 0;
        for (let page = 0; page < TIMELINE_MAX_PAGES; page += 1) {
          const url = requestUrl(
            identity,
            `git/repositories/${encodeURIComponent(identity.repository)}/pullRequests/${input.prNumber}/threads`,
            `$top=${Math.max(1, 500)}${skip > 0 ? `&$skip=${skip}` : ""}`,
          );
          const threads = await requestJson(ctx, AzureThreadListSchema, "GET", url);
          for (const thread of threads.value) {
            items.push(...threadToTimelineItems(thread, pullRequestUrl));
          }
          skip += threads.value.length;
          if (threads.value.length === 0 || threads.value.length < 500) {
            truncated = false;
            break;
          }
          truncated = page === TIMELINE_MAX_PAGES - 1;
        }
        items.sort(compareTimelineItems);
        return { ...errorIdentity, items, truncated, error: null };
      } catch (error) {
        const mapped = mapTimelineError(error);
        return { ...errorIdentity, items: [], truncated: false, error: mapped };
      }
    },

    async getCheckDetails(input: GetCheckDetailsOptions): Promise<CheckDetails> {
      const identity = await requireIdentity(input.cwd, input.remoteUrl);
      const ctx = ctxFor(identity, input.cwd);
      return readCheckDetails(ctx, input, async () => {
        if (input.changeRequestNumber !== undefined) {
          return getPullRequestById(ctx, input.changeRequestNumber);
        }
        const branch = await resolveCurrentBranch(input.cwd);
        if (!branch) {
          throw new AzureDevOpsCommandError({
            args: ["GET", "check-details"],
            cwd: input.cwd,
            exitCode: null,
            stderr: "Azure DevOps check details require a current branch",
          });
        }
        const match = await findCurrentPullRequest({ cwd: input.cwd, headRef: branch });
        if (!match) {
          throw new AzureDevOpsCommandError({
            args: ["GET", "check-details"],
            cwd: input.cwd,
            exitCode: null,
            stderr: `Azure DevOps pull request for branch ${branch} was not found`,
          });
        }
        return { pull: match.pull };
      });
    },

    async searchIssuesAndPrs(input: SearchIssuesAndPrsOptions): Promise<SearchResult> {
      if (input.force && !input.reason) {
        throw new Error("ForgeService forced read requires a reason");
      }
      const kinds = normalizeForgeSearchKinds(input.kinds);
      const shouldFetchIssues = kinds.includes("issue");
      const shouldFetchPullRequests = kinds.includes("change_request");
      const identity = await requireIdentity(input.cwd, input.remoteUrl);
      const ctx = ctxFor(identity, input.cwd);
      const limit = input.limit;
      const [issuesResult, pullsResult] = await Promise.allSettled([
        shouldFetchIssues
          ? searchWorkItems(ctx, input.query, limit ?? ISSUE_LIST_PAGE_SIZE)
          : Promise.resolve<IssueSummary[] | null>(null),
        shouldFetchPullRequests
          ? this.listPullRequests({ cwd: input.cwd, query: input.query, limit })
          : Promise.resolve<PullRequestSummary[] | null>(null),
      ]);
      const results: PromiseSettledResult<unknown>[] = shouldFetchIssues ? [issuesResult] : [];
      if (shouldFetchPullRequests) results.push(pullsResult);
      const unavailable = unavailableSearchAuthState(results);
      if (unavailable) {
        return createUnavailableSearchResult(unavailable.authState);
      }
      const failed = results.find((result) => result.status === "rejected");
      if (failed && failed.status === "rejected") {
        throw failed.reason;
      }
      const items = toSearchItems({
        issues: issuesResult.status === "fulfilled" ? issuesResult.value : null,
        pulls: pullsResult.status === "fulfilled" ? pullsResult.value : null,
      });
      return {
        items,
        featuresEnabled: true,
        authState: "authenticated",
        githubFeaturesEnabled: true,
      };
    },

    async listIssues(input: ListIssuesOptions): Promise<IssueSummary[]> {
      const identity = await requireIdentity(input.cwd, input.remoteUrl);
      const ctx = ctxFor(identity, input.cwd);
      const issues = await loadOpenWorkItems(ctx, input.limit ?? ISSUE_LIST_PAGE_SIZE);
      // A work-item scope missing from the token yields an empty list, not an
      // error: the PR half of the feature works without Azure Boards.
      const query = input.query?.trim().toLowerCase();
      return query ? issues.filter((issue) => issue.title.toLowerCase().includes(query)) : issues;
    },

    createPullRequest,

    mergePullRequest,

    async enablePullRequestAutoMerge(
      input: EnablePullRequestAutoMergeOptions,
    ): Promise<{ success: true }> {
      return setAutoComplete(input, true);
    },

    async disablePullRequestAutoMerge(
      input: DisablePullRequestAutoMergeOptions,
    ): Promise<{ success: true }> {
      return setAutoComplete(input, false);
    },

    async isAuthenticated(input: { cwd: string } & ForgeReadOptions): Promise<boolean> {
      let identity: AzureDevOpsRemoteIdentity;
      try {
        identity = await requireIdentity(input.cwd, input.remoteUrl);
      } catch {
        return false;
      }
      const ctx = ctxFor(identity, input.cwd);
      try {
        await requestJson(
          ctx,
          AzurePullRequestListSchema,
          "GET",
          pullRequestsUrl(identity, { "searchCriteria.status": OPEN_PR_STATES, $top: 1 }),
        );
        return true;
      } catch (error) {
        if (isAuthDegradable(error)) {
          return false;
        }
        throw error;
      }
    },

    invalidate(input: { cwd: string }): void {
      identityByCwd.delete(input.cwd);
    },

    dispose(): void {
      identityByCwd.clear();
      cachedToken = null;
      tokenMissUntil = 0;
    },
  };

  // -------------------------------------------------------------------------
  // Closures used by the public method object.
  // -------------------------------------------------------------------------

  function mapTimelineError(error: unknown): PullRequestTimelineError {
    if (error instanceof AzureDevOpsAuthenticationError) {
      return { kind: "forbidden", message: error.message };
    }
    if (error instanceof AzureDevOpsCommandError) {
      if (error.statusCode !== null) {
        return {
          kind: classifyTimelineStatus(error.statusCode),
          message: error.stderr || error.message,
        };
      }
      return { kind: "unknown", message: error.stderr || error.message };
    }
    return { kind: "unknown", message: error instanceof Error ? error.message : String(error) };
  }
}

function summarizeErrorBody(body: string): string {
  const trimmed = body.trim();
  if (!trimmed) return "";
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isPlainObject(parsed) && typeof parsed.message === "string") {
      return `: ${parsed.message}`;
    }
  } catch {
    // Not JSON; fall back to a short text excerpt.
  }
  if (isHtml(null, trimmed)) return ": sign-in page returned";
  return `: ${trimmed.replace(/\s+/gu, " ").slice(0, 200)}`;
}
