import { z } from "zod";
import type { ChangeRequestSnapshot } from "./change-request-source.js";
import { parseOptionalTime } from "./forge-service.js";

const PAGE_SIZE = 100;
// GitHub charges GraphQL points for requested nested connections, even on quiet PRs.
const REVIEW_THREAD_PAGE_SIZE = 20;
export const GITHUB_POLL_CHECK_CONTEXT_FIELDS = `
  __typename
  ... on CheckRun {
    id databaseId name status conclusion detailsUrl startedAt completedAt
    checkSuite { workflowRun { databaseId workflow { name } } }
  }
  ... on StatusContext { id context state targetUrl createdAt }
`;

export function resolveGitHubChangeRequest(input: string): string {
  const match =
    /^https:\/\/([a-z0-9.-]+)\/([a-z0-9_-]+)\/([a-z0-9_.-]+)\/pull\/(\d+)\/?(?:[?#][^\s]*)?$/i.exec(
      input.trim(),
    );
  if (!match) throw new Error("Enter a GitHub pull request URL.");
  const [, hostname, owner, repo, number] = match;
  const host = hostname.toLowerCase().replace(/\.$/, "");
  const id = Number(number);
  if (!Number.isInteger(id) || id < 1 || id > 2_147_483_647 || repo === "." || repo === "..") {
    throw new Error("Enter a GitHub pull request URL.");
  }
  return `https://${host}/${owner.toLowerCase()}/${repo.toLowerCase()}/pull/${id}`;
}

function identity(url: string) {
  const address = new URL(url);
  const [, owner, repo, , number] = address.pathname.split("/");
  return { host: address.hostname, owner, repo, number: Number(number) };
}

export function githubChangeRequestHost(url: string): string {
  return identity(url).host;
}

export function describeGitHubChangeRequest(url: string): string {
  const { host, owner, repo, number } = identity(url);
  const project = host === "github.com" ? `${owner}/${repo}` : `${host}/${owner}/${repo}`;
  return `${project} #${number}`;
}

const pageSchema = z.object({
  nodes: z.array(z.unknown()),
  pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() }),
});
const rollupSchema = z.object({ state: z.string(), contexts: pageSchema });
const failedStates = new Set([
  "FAILURE",
  "ERROR",
  "TIMED_OUT",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  // GitHub counts a cancelled run as failing, and GitHub Actions reports a job that exceeded
  // its timeout as cancelled.
  "CANCELLED",
]);
const checkUrlSchema = z.url({ protocol: /^https?$/ });
const checkSchema = z
  .discriminatedUnion("__typename", [
    z.object({
      __typename: z.literal("CheckRun"),
      id: z.string(),
      name: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      detailsUrl: z.string().nullish(),
      startedAt: z.string().nullish(),
      completedAt: z.string().nullish(),
      checkSuite: z
        .object({ workflowRun: z.object({ databaseId: z.number().nullish() }).nullish() })
        .nullish(),
    }),
    z.object({
      __typename: z.literal("StatusContext"),
      id: z.string(),
      context: z.string(),
      targetUrl: z.string().nullish(),
      state: z.string(),
      createdAt: z.string().nullish(),
    }),
  ])
  .transform((check) => {
    const precedence = githubCheckPrecedence(check);
    if (check.__typename === "CheckRun") {
      const status = check.status === "COMPLETED" ? check.conclusion : "PENDING";
      return {
        ...precedence,
        check: {
          id: check.id,
          name: check.name,
          state: checkState(status),
          url: checkUrlSchema.safeParse(check.detailsUrl).data,
        },
      };
    }
    return {
      ...precedence,
      check: {
        id: check.id,
        name: check.context,
        state: checkState(check.state),
        url: checkUrlSchema.safeParse(check.targetUrl).data,
      },
    };
  });

export interface GitHubCheckPrecedence {
  recency: number;
  skipped: boolean;
}

/**
 * Precedence key for a GitHub statusCheckRollup context (`CheckRun` or `StatusContext`).
 * Within one check name, any real run outranks a `COMPLETED`/`SKIPPED` run, and ties break
 * by newest workflow run ID (or completion/start/creation timestamp).
 */
export function githubCheckPrecedence(
  context:
    | {
        __typename: "CheckRun";
        status?: string | null;
        conclusion?: string | null;
        startedAt?: string | null;
        completedAt?: string | null;
        checkSuite?: { workflowRun?: { databaseId?: number | null } | null } | null;
      }
    | {
        __typename: "StatusContext";
        createdAt?: string | null;
      },
): GitHubCheckPrecedence {
  if (context.__typename === "StatusContext") {
    return { recency: parseOptionalTime(context.createdAt ?? null), skipped: false };
  }
  const workflowRunId = context.checkSuite?.workflowRun?.databaseId;
  const recency =
    typeof workflowRunId === "number"
      ? workflowRunId
      : parseOptionalTime(context.completedAt ?? context.startedAt ?? null);
  return {
    recency,
    skipped: context.status === "COMPLETED" && context.conclusion === "SKIPPED",
  };
}

/**
 * Reports whether `candidate` supersedes `current` for the same GitHub check name.
 * A skipped run (for example a draft `synchronize` run racing `ready_for_review`) never
 * replaces a real run; otherwise the more recent run wins.
 */
export function shouldReplaceGitHubCheck(
  current: GitHubCheckPrecedence | undefined,
  candidate: GitHubCheckPrecedence,
): boolean {
  if (!current) return true;
  if (current.skipped !== candidate.skipped) return !candidate.skipped;
  return candidate.recency > current.recency;
}

function checkState(status: string | null): ChangeRequestSnapshot["checksState"] {
  if (status === "SUCCESS") return "passed";
  if (status === "EXPECTED" || status === "PENDING") return "pending";
  if (status && failedStates.has(status)) return "failed";
  return "neutral";
}

function overallChecksState(
  checks: ChangeRequestSnapshot["checks"],
): ChangeRequestSnapshot["checksState"] {
  if (!checks.length) return "neutral";
  if (checks.some((check) => check.state === "failed")) return "failed";
  if (checks.some((check) => check.state === "pending")) return "pending";
  return "passed";
}

const activitySchema = z.object({
  id: z.string(),
  url: z.string().url(),
});
const editableActivitySchema = activitySchema.extend({
  lastEditedAt: z.string().nullable(),
});
const commentSchema = editableActivitySchema.extend({
  createdAt: z.string(),
  updatedAt: z.string(),
});
const reviewSchema = editableActivitySchema.extend({ submittedAt: z.string().nullable() });
const inlineSchema = editableActivitySchema.extend({ publishedAt: z.string().nullable() });
const mergeQueueRemovalSchema = z.object({ id: z.string(), reason: z.string().nullable() });
const prStates = { OPEN: "open", CLOSED: "closed", MERGED: "merged" } as const;
const prSchema = z.object({
  state: z.enum(["OPEN", "CLOSED", "MERGED"]),
  headRefOid: z.string(),
  reviewDecision: z.string().nullable(),
  statusCheckRollup: rollupSchema.nullable(),
  comments: pageSchema,
  reviews: pageSchema,
  reviewThreads: pageSchema,
  timelineItems: z.object({ nodes: z.array(mergeQueueRemovalSchema) }),
});

// Merge queue checks run on a queue branch, so their failures never reach the head commit's
// rollup. A removal is the only signal; a poll never sees more than a few new ones.
const mergeQueueRemovals = `timelineItems(last: 10, itemTypes: [REMOVED_FROM_MERGE_QUEUE_EVENT]) {
    nodes { ... on RemovedFromMergeQueueEvent { id reason } }
  }`;

function connection(name: string, fields: string, cursor?: string, size = PAGE_SIZE) {
  return `${name}(first: ${size}${cursor ? `, after: ${JSON.stringify(cursor)}` : ""}) {
    pageInfo { hasNextPage endCursor }
    nodes { ${fields} }
  }`;
}

function conversation(cursor?: string) {
  return `comments(last: ${PAGE_SIZE}, orderBy: { field: UPDATED_AT, direction: ASC }${cursor ? `, before: ${JSON.stringify(cursor)}` : ""}) {
    pageInfo { hasNextPage: hasPreviousPage endCursor: startCursor }
    nodes { id url createdAt updatedAt lastEditedAt }
  }`;
}

function pullRequest(url: string, fields: string) {
  const { owner, repo, number } = identity(url);
  return `repository(owner: ${JSON.stringify(owner)}, name: ${JSON.stringify(repo)}) {
    pullRequest(number: ${number}) { ${fields} }
  }`;
}

function thread(id: string, fields: string) {
  return `node(id: ${JSON.stringify(id)}) { ... on PullRequestReviewThread { ${fields} } }`;
}

interface PageRead {
  url: string;
  selection: string;
  accept(value: unknown): void;
}

interface ChangeRequestPageSelection {
  url: string;
  graphql: string;
}

interface ReadOptions {
  read(selections: ChangeRequestPageSelection[]): Promise<Record<string, unknown>>;
  batchSize: number;
  firstBatchSize: number;
  onChecks(url: string, headSha: string, contexts: unknown[]): void;
  isObserved(url: string): boolean;
  knownActivityRevisions(url: string): Readonly<Record<string, string>> | undefined;
}

const pullRequestResult = z
  .object({ pullRequest: z.unknown() })
  .transform((result) => result.pullRequest);
const threadResult = z.object({ comments: pageSchema });
const reviewFields = "id url submittedAt lastEditedAt";
const inlineFields = "id url publishedAt lastEditedAt";
const threadFields = `id ${connection("comments", inlineFields, undefined, 10)}`;

export async function readGitHubChangeRequests(
  urls: string[],
  { read, batchSize, firstBatchSize, onChecks, isObserved, knownActivityRevisions }: ReadOptions,
): Promise<Map<string, ChangeRequestSnapshot | Error>> {
  const snapshots = new Map<string, ChangeRequestSnapshot>();
  const failed = new Map<string, Error>();
  const pending: PageRead[] = [];

  function schedulePages(
    url: string,
    page: z.infer<typeof pageSchema>,
    consume: (nodes: unknown[]) => boolean | void,
    select: (cursor: string) => string,
    extract: (value: unknown) => z.infer<typeof pageSchema>,
    cursors = new Set<string>(),
  ): void {
    if (consume(page.nodes) === false || !page.pageInfo.hasNextPage) return;
    const cursor = page.pageInfo.endCursor;
    if (!cursor || cursors.has(cursor))
      throw new Error("GitHub returned an invalid pagination cursor.");
    cursors.add(cursor);
    pending.push({
      url,
      selection: select(cursor),
      accept: (value) => schedulePages(url, extract(value), consume, select, extract, cursors),
    });
  }

  function schedulePullRequestPages(
    url: string,
    name: string,
    fields: string,
    page: z.infer<typeof pageSchema>,
    consume: (nodes: unknown[]) => void,
    size = PAGE_SIZE,
  ) {
    schedulePages(
      url,
      page,
      consume,
      (cursor) => pullRequest(url, connection(name, fields, cursor, size)),
      (value) => z.record(z.string(), pageSchema).parse(pullRequestResult.parse(value))[name]!,
    );
  }

  for (const url of urls) {
    pending.push({
      url,
      selection: pullRequest(
        url,
        `
        state headRefOid reviewDecision
        statusCheckRollup { state ${connection("contexts", GITHUB_POLL_CHECK_CONTEXT_FIELDS)} }
        ${conversation()}
        ${connection("reviews", reviewFields)}
        ${connection("reviewThreads", threadFields, undefined, REVIEW_THREAD_PAGE_SIZE)}
        ${mergeQueueRemovals}
      `,
      ),
      accept(result) {
        const pr = prSchema.parse(pullRequestResult.parse(result));
        onChecks(url, pr.headRefOid, pr.statusCheckRollup?.contexts.nodes ?? []);
        const snapshot: ChangeRequestSnapshot = {
          state: prStates[pr.state],
          headSha: pr.headRefOid,
          checksState: "neutral",
          checks: [],
          reviewDecision: pr.reviewDecision,
          activity: pr.timelineItems.nodes
            // The queue also records a removal when it merges the PR; the state change reports that.
            .filter(({ reason }) => reason !== "merged")
            .map(({ id, reason }) => ({
              id,
              url,
              kind: "merge queue removal",
              message: `Removed from the merge queue${reason ? ` (${reason})` : ""}.`,
            })),
        };
        snapshots.set(url, snapshot);
        if (pr.statusCheckRollup) {
          // GitHub's rollup state also counts runs that a newer run of the same check replaced.
          const latestRuns = new Map<string, z.infer<typeof checkSchema>>();
          schedulePages(
            url,
            pr.statusCheckRollup.contexts,
            (nodes) => {
              for (const run of z.array(checkSchema).parse(nodes)) {
                if (shouldReplaceGitHubCheck(latestRuns.get(run.check.name), run)) {
                  latestRuns.set(run.check.name, run);
                }
              }
              snapshot.checks = [...latestRuns.values()].map(({ check }) => check);
              snapshot.checksState = overallChecksState(snapshot.checks);
            },
            (cursor) =>
              pullRequest(
                url,
                `headRefOid statusCheckRollup { state ${connection("contexts", GITHUB_POLL_CHECK_CONTEXT_FIELDS, cursor)} }`,
              ),
            (value) => {
              const next = prSchema
                .pick({ headRefOid: true, statusCheckRollup: true })
                .parse(pullRequestResult.parse(value));
              if (
                next.headRefOid !== pr.headRefOid ||
                next.statusCheckRollup?.state !== pr.statusCheckRollup?.state ||
                !next.statusCheckRollup
              ) {
                throw new Error("The pull request checks changed during pagination.");
              }
              return next.statusCheckRollup.contexts;
            },
          );
        }
        const revisions = knownActivityRevisions(url);
        let committedUpdate: string | undefined;
        schedulePages(
          url,
          pr.comments,
          (nodes) => {
            const comments = z.array(commentSchema).parse(nodes);
            for (const { createdAt, lastEditedAt, updatedAt: _updatedAt, ...item } of comments) {
              snapshot.activity.push({
                ...item,
                updatedAt: lastEditedAt ?? createdAt,
                kind: "comment",
              });
            }
            // Walk from newest to oldest. Finish reading all comments that
            // share the committed timestamp, even if they span pages.
            // Stop only when a comment's stored edit revision still matches GitHub's updatedAt
            // so a non-edit updatedAt bump never cuts off older edits ahead of it.
            for (const { id, updatedAt } of comments.toReversed()) {
              if (committedUpdate === undefined && revisions?.[id] === updatedAt) {
                committedUpdate = updatedAt;
              }
              if (committedUpdate !== undefined && updatedAt < committedUpdate) return false;
            }
          },
          (cursor) => pullRequest(url, conversation(cursor)),
          (value) =>
            z.object({ comments: pageSchema }).parse(pullRequestResult.parse(value)).comments,
        );
        schedulePullRequestPages(url, "reviews", reviewFields, pr.reviews, (nodes) => {
          for (const { submittedAt, lastEditedAt, ...item } of z.array(reviewSchema).parse(nodes)) {
            if (submittedAt)
              snapshot.activity.push({
                ...item,
                updatedAt: lastEditedAt ?? submittedAt,
                kind: "review",
              });
          }
        });
        schedulePullRequestPages(
          url,
          "reviewThreads",
          threadFields,
          pr.reviewThreads,
          (nodes) => {
            for (const { id, comments } of z
              .array(threadResult.extend({ id: z.string() }))
              .parse(nodes)) {
              const select = (cursor?: string) =>
                thread(id, connection("comments", inlineFields, cursor));
              const extract = (value: unknown) => threadResult.parse(value).comments;
              schedulePages(
                url,
                comments,
                (inlineNodes) => {
                  for (const { publishedAt, lastEditedAt, ...item } of z
                    .array(inlineSchema)
                    .parse(inlineNodes)) {
                    if (publishedAt)
                      snapshot.activity.push({
                        ...item,
                        updatedAt: lastEditedAt ?? publishedAt,
                        kind: "inline comment",
                      });
                  }
                },
                select,
                extract,
              );
            }
          },
          REVIEW_THREAD_PAGE_SIZE,
        );
      },
    });
  }

  let pageSize = firstBatchSize;
  while (pending.length) {
    const batch = pending
      .splice(0, pageSize)
      .filter(({ url }) => !failed.has(url) && isObserved(url));
    pageSize = batchSize;
    if (!batch.length) continue;
    try {
      const selections = batch.map(({ url, selection }, index) => ({
        url,
        graphql: `request${index}: ${selection}`,
      }));
      const data = await read(selections);
      for (const [index, page] of batch.entries()) {
        if (failed.has(page.url) || !isObserved(page.url)) continue;
        try {
          page.accept(data[`request${index}`]);
        } catch (cause) {
          failed.set(page.url, new Error(`Could not read ${page.url}.`, { cause }));
        }
      }
    } catch (cause) {
      for (const { url } of batch) {
        failed.set(
          url,
          new Error(`Could not read ${url}. ${cause instanceof Error ? cause.message : ""}`, {
            cause,
          }),
        );
      }
    }
  }

  return new Map(
    urls.filter(isObserved).map((url) => [url, failed.get(url) ?? snapshots.get(url)!]),
  );
}
