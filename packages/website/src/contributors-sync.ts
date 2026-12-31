import {
  CONTRIBUTORS_CACHE_KEY,
  SHOWN_CONTRIBUTOR_LIMIT,
  sizedAvatarUrl,
  type Contributors,
} from "./contributors.ts";
import type { CachedValue } from "./github-cache.ts";

export const CONTRIBUTORS_SYNC_STATE_KEY = "github-contributors-sync:v1";
const DEFAULT_FULL_SYNC_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000;

const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";
const CLOUDFLARE_API_BASE = "https://api.cloudflare.com/client/v4";
const DEFAULT_PAGE_SIZE = 100;
const MAX_FETCH_ATTEMPTS = 4;
const INITIAL_RETRY_DELAY_MS = 1000;
const FETCH_TIMEOUT_MS = 30_000;

/** The maintainer is thanked elsewhere; the wall is for everyone else. */
const MAINTAINER_LOGIN = "boudra";

/**
 * Verified non-`[bot]` bot and AI accounts in `getpaseo/paseo` commit history.
 * Derived into exact databaseId and exact lowercase login sets from one table —
 * never substring match, so real human logins like `claudesortwell` (id 41422239)
 * are never excluded.
 */
const EXCLUDED_BOT_ACCOUNTS: ReadonlyArray<{ id: number; login: string }> = [
  { id: 81847, login: "claude" },
  { id: 302489098, login: "paseo-bot" },
  { id: 267193182, login: "codex" },
  { id: 199161495, login: "cursoragent" },
  { id: 291667613, login: "antfubot" },
  { id: 223556219, login: "copilot" },
];

const EXCLUDED_BOT_ACCOUNT_IDS = new Set<number>(EXCLUDED_BOT_ACCOUNTS.map((entry) => entry.id));
const EXCLUDED_BOT_LOGINS = new Set<string>(EXCLUDED_BOT_ACCOUNTS.map((entry) => entry.login));

export interface GitHubActorUser {
  databaseId: number;
  login: string;
  avatarUrl: string;
  url: string;
}

export interface CommitRecord {
  oid: string;
  parentCount: number;
  firstParentOid: string | null;
  authors: GitHubActorUser[];
}

export interface ContributorLedgerEntry {
  id: number;
  login: string;
  avatarUrl: string;
  htmlUrl: string;
  commits: number;
}

export interface ContributorsSyncState {
  version: 1;
  headOid: string;
  fullSyncAt: number;
  syncedAt: number;
  entries: ContributorLedgerEntry[];
}

export interface ContributorStore {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
}

interface CloudflareKvConfig {
  accountId: string;
  namespaceId: string;
  apiToken: string;
  fetchFn?: typeof fetch;
}

interface SyncContributorsOptions {
  owner: string;
  repo: string;
  githubToken: string;
  store?: ContributorStore | null;
  forceFull?: boolean;
  dryRun?: boolean;
  fullSyncIntervalMs?: number;
  pageSize?: number;
  now?: () => number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

interface SyncContributorsResult {
  mode: "full" | "incremental";
  pagesFetched: number;
  commitsScanned: number;
  headOid: string;
  contributors: Contributors;
  entries: ContributorLedgerEntry[];
  wroteKv: boolean;
}

const COMMIT_HISTORY_FIELDS = `
oid
history(first: $pageSize, after: $cursor) {
  pageInfo {
    hasNextPage
    endCursor
  }
  nodes {
    oid
    parents(first: 2) {
      totalCount
      nodes {
        oid
      }
    }
    authors(first: 20) {
      nodes {
        user {
          databaseId
          login
          avatarUrl
          url
        }
      }
    }
  }
}
`;

const DEFAULT_BRANCH_HISTORY_QUERY = `
query($owner: String!, $repo: String!, $pageSize: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    defaultBranchRef {
      target {
        ... on Commit {
          ${COMMIT_HISTORY_FIELDS}
        }
      }
    }
  }
}
`;

const PINNED_COMMIT_HISTORY_QUERY = `
query($owner: String!, $repo: String!, $oid: GitObjectID!, $pageSize: Int!, $cursor: String) {
  repository(owner: $owner, name: $repo) {
    object(oid: $oid) {
      ... on Commit {
        ${COMMIT_HISTORY_FIELDS}
      }
    }
  }
}
`;

export function isIncludedContributor(actor: { databaseId: number; login: string }): boolean {
  const login = actor.login.toLowerCase();
  if (login === MAINTAINER_LOGIN) return false;
  if (login.endsWith("[bot]")) return false;
  if (EXCLUDED_BOT_ACCOUNT_IDS.has(actor.databaseId)) return false;
  if (EXCLUDED_BOT_LOGINS.has(login)) return false;
  return true;
}

function isLedgerEntry(value: unknown): value is ContributorLedgerEntry {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    typeof record.id === "number" &&
    Number.isInteger(record.id) &&
    typeof record.login === "string" &&
    typeof record.avatarUrl === "string" &&
    typeof record.htmlUrl === "string" &&
    typeof record.commits === "number" &&
    Number.isInteger(record.commits) &&
    record.commits >= 0
  );
}

function isContributorsSyncState(value: unknown): value is ContributorsSyncState {
  if (typeof value !== "object" || value === null) return false;
  const record = value as Record<string, unknown>;
  return (
    record.version === 1 &&
    typeof record.headOid === "string" &&
    record.headOid.length > 0 &&
    typeof record.fullSyncAt === "number" &&
    typeof record.syncedAt === "number" &&
    Array.isArray(record.entries) &&
    record.entries.every(isLedgerEntry)
  );
}

/**
 * Merges newly scanned commits (ordered newest-first) onto an existing ledger.
 * Establishes eligibility and canonical ranking once: skips merge commits
 * (`parentCount > 1`), deduplicates authors per commit by account ID, keeps raw
 * avatar URLs (display sizing happens when projecting the wall), and preserves
 * the newest observed login/avatar/URL for each user.
 */
function applyCommitsToLedger(
  base: ReadonlyArray<ContributorLedgerEntry>,
  commits: ReadonlyArray<CommitRecord>,
): ContributorLedgerEntry[] {
  const byId = new Map<number, ContributorLedgerEntry>();
  for (const entry of base) {
    if (entry.commits <= 0) continue;
    if (!isIncludedContributor({ databaseId: entry.id, login: entry.login })) continue;
    byId.set(entry.id, { ...entry });
  }

  const seenProfileInNewCommits = new Set<number>();

  for (const commit of commits) {
    if (commit.parentCount > 1) continue;
    const seenInCommit = new Set<number>();

    for (const author of commit.authors) {
      if (!isIncludedContributor(author)) continue;
      if (seenInCommit.has(author.databaseId)) continue;
      seenInCommit.add(author.databaseId);

      const existing = byId.get(author.databaseId);
      if (!existing) {
        byId.set(author.databaseId, {
          id: author.databaseId,
          login: author.login,
          avatarUrl: author.avatarUrl,
          htmlUrl: author.url,
          commits: 1,
        });
        seenProfileInNewCommits.add(author.databaseId);
        continue;
      }

      existing.commits += 1;
      if (!seenProfileInNewCommits.has(author.databaseId)) {
        existing.login = author.login;
        existing.avatarUrl = author.avatarUrl;
        existing.htmlUrl = author.url;
        seenProfileInNewCommits.add(author.databaseId);
      }
    }
  }

  return [...byId.values()].sort(compareLedgerEntries);
}

function compareLedgerEntries(a: ContributorLedgerEntry, b: ContributorLedgerEntry): number {
  if (b.commits !== a.commits) return b.commits - a.commits;
  const loginOrder = a.login.toLowerCase().localeCompare(b.login.toLowerCase());
  if (loginOrder !== 0) return loginOrder;
  return a.id - b.id;
}

/** Projects an already-filtered, canonically sorted ledger into the website wall snapshot. */
function projectContributors(entries: ReadonlyArray<ContributorLedgerEntry>): Contributors {
  return {
    total: entries.length,
    shown: entries.slice(0, SHOWN_CONTRIBUTOR_LIMIT).map((entry) => ({
      login: entry.login,
      avatarUrl: sizedAvatarUrl(entry.avatarUrl),
      htmlUrl: entry.htmlUrl,
    })),
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRetryableStatus(status: number): boolean {
  return status === 429 || status === 500 || status === 502 || status === 503 || status === 504;
}

function retryDelayMs(response: Response | null, attempt: number): number {
  const retryAfter = response?.headers.get("retry-after");
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  }
  return INITIAL_RETRY_DELAY_MS * 2 ** (attempt - 1);
}

async function fetchWithRetry(
  url: string,
  init: RequestInit,
  fetchFn: typeof fetch,
  sleepFn: (ms: number) => Promise<void>,
): Promise<Response> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= MAX_FETCH_ATTEMPTS; attempt++) {
    let response: Response;
    try {
      response = await fetchFn(url, {
        ...init,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
    } catch (error) {
      lastError = error;
      if (attempt === MAX_FETCH_ATTEMPTS) throw error;
      await sleepFn(retryDelayMs(null, attempt));
      continue;
    }

    if (!isRetryableStatus(response.status) || attempt === MAX_FETCH_ATTEMPTS) {
      return response;
    }
    await sleepFn(retryDelayMs(response, attempt));
  }
  throw lastError instanceof Error ? lastError : new Error("Request failed");
}

interface RawGraphQLAuthorNode {
  user?: {
    databaseId?: unknown;
    login?: unknown;
    avatarUrl?: unknown;
    url?: unknown;
  } | null;
}

interface RawGraphQLCommitNode {
  oid?: unknown;
  parents?: {
    totalCount?: unknown;
    nodes?: Array<{ oid?: unknown } | null> | null;
  } | null;
  authors?: {
    nodes?: Array<RawGraphQLAuthorNode | null> | null;
  } | null;
}

interface RawGraphQLCommitTarget {
  oid?: unknown;
  history?: {
    pageInfo?: {
      hasNextPage?: unknown;
      endCursor?: unknown;
    };
    nodes?: Array<RawGraphQLCommitNode | null>;
  };
}

interface RawGraphQLResponse {
  errors?: Array<{ message?: string }>;
  data?: {
    repository?: {
      defaultBranchRef?: {
        target?: RawGraphQLCommitTarget;
      } | null;
      object?: RawGraphQLCommitTarget | null;
    } | null;
  };
}

interface HistoryPage {
  headOid: string;
  hasNextPage: boolean;
  endCursor: string | null;
  commits: CommitRecord[];
}

function parseCommitNode(node: RawGraphQLCommitNode): CommitRecord | null {
  if (typeof node.oid !== "string" || node.oid.length === 0) return null;
  const parentCount = typeof node.parents?.totalCount === "number" ? node.parents.totalCount : 0;
  const firstParentRaw = node.parents?.nodes?.[0]?.oid;
  const firstParentOid = typeof firstParentRaw === "string" ? firstParentRaw : null;

  const authors: GitHubActorUser[] = [];
  for (const authorNode of node.authors?.nodes ?? []) {
    const user = authorNode?.user;
    if (!user) continue;
    if (
      typeof user.databaseId !== "number" ||
      typeof user.login !== "string" ||
      typeof user.avatarUrl !== "string" ||
      typeof user.url !== "string"
    ) {
      continue;
    }
    authors.push({
      databaseId: user.databaseId,
      login: user.login,
      avatarUrl: user.avatarUrl,
      url: user.url,
    });
  }

  return {
    oid: node.oid,
    parentCount,
    firstParentOid,
    authors,
  };
}

function parseHistoryPage(
  payload: RawGraphQLResponse,
  pinnedOid: string | null,
  owner: string,
  repo: string,
): HistoryPage {
  if (Array.isArray(payload.errors) && payload.errors.length > 0) {
    const messages = payload.errors.map((error) => error.message ?? "unknown error").join("; ");
    throw new Error(`GitHub GraphQL error: ${messages}`);
  }

  const target = pinnedOid
    ? payload.data?.repository?.object
    : payload.data?.repository?.defaultBranchRef?.target;
  const headOid = target?.oid;
  const history = target?.history;
  if (typeof headOid !== "string" || !history || !Array.isArray(history.nodes)) {
    throw new Error(`GitHub GraphQL returned no commit history for ${owner}/${repo}`);
  }

  const commits: CommitRecord[] = [];
  for (const node of history.nodes) {
    if (!node) continue;
    const parsed = parseCommitNode(node);
    if (parsed) commits.push(parsed);
  }

  return {
    headOid,
    hasNextPage: history.pageInfo?.hasNextPage === true,
    endCursor: typeof history.pageInfo?.endCursor === "string" ? history.pageInfo.endCursor : null,
    commits,
  };
}

async function fetchHistoryPage(options: {
  owner: string;
  repo: string;
  githubToken: string;
  pageSize: number;
  pinnedOid: string | null;
  cursor: string | null;
  fetchFn: typeof fetch;
  sleepFn: (ms: number) => Promise<void>;
}): Promise<HistoryPage> {
  const query = options.pinnedOid ? PINNED_COMMIT_HISTORY_QUERY : DEFAULT_BRANCH_HISTORY_QUERY;
  const variables = {
    owner: options.owner,
    repo: options.repo,
    pageSize: options.pageSize,
    cursor: options.cursor,
    ...(options.pinnedOid ? { oid: options.pinnedOid } : {}),
  };

  const response = await fetchWithRetry(
    GITHUB_GRAPHQL_URL,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${options.githubToken}`,
        "Content-Type": "application/json",
        "User-Agent": "paseo-website-contributors-sync",
      },
      body: JSON.stringify({ query, variables }),
    },
    options.fetchFn,
    options.sleepFn,
  );

  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`GitHub GraphQL HTTP ${response.status}: ${body.slice(0, 500)}`);
  }

  const payload = (await response.json()) as RawGraphQLResponse;
  return parseHistoryPage(payload, options.pinnedOid, options.owner, options.repo);
}

export function createCloudflareKvStore(config: CloudflareKvConfig): ContributorStore {
  const fetchFn = config.fetchFn ?? fetch;
  const baseUrl = `${CLOUDFLARE_API_BASE}/accounts/${encodeURIComponent(config.accountId)}/storage/kv/namespaces/${encodeURIComponent(config.namespaceId)}/values`;

  function valueUrl(key: string): string {
    return `${baseUrl}/${encodeURIComponent(key)}`;
  }

  return {
    async get(key: string): Promise<string | null> {
      const response = await fetchFn(valueUrl(key), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${config.apiToken}`,
        },
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (response.status === 404) return null;
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(
          `Cloudflare KV GET ${key} failed (${response.status}): ${body.slice(0, 500)}`,
        );
      }
      return response.text();
    },

    async put(key: string, value: string): Promise<void> {
      const response = await fetchFn(valueUrl(key), {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${config.apiToken}`,
          "Content-Type": "application/json",
        },
        body: value,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        const body = await response.text().catch(() => "");
        throw new Error(
          `Cloudflare KV PUT ${key} failed (${response.status}): ${body.slice(0, 500)}`,
        );
      }
    },
  };
}

async function readSyncState(
  store: ContributorStore | null,
): Promise<ContributorsSyncState | null> {
  if (!store) return null;
  const raw = await store.get(CONTRIBUTORS_SYNC_STATE_KEY);
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isContributorsSyncState(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

interface HistoryScanState {
  mode: "full" | "incremental";
  checkpointHeadOid: string | null;
  expectedNextOid: string | null;
  scannedCommits: CommitRecord[];
}

function appendPageCommits(state: HistoryScanState, commits: ReadonlyArray<CommitRecord>): boolean {
  for (const commit of commits) {
    if (state.mode === "incremental" && state.checkpointHeadOid) {
      if (commit.oid === state.checkpointHeadOid && commit.oid === state.expectedNextOid) {
        return true;
      }
      // Only stay incremental while commits form an unbroken single-parent chain from HEAD
      // to the checkpoint. Any merge commit or non-linear history promotes to a full scan so
      // merged branch commits with older timestamps are never missed.
      if (
        commit.oid !== state.expectedNextOid ||
        commit.parentCount !== 1 ||
        commit.firstParentOid === null
      ) {
        state.mode = "full";
      } else {
        state.expectedNextOid = commit.firstParentOid;
      }
    }
    state.scannedCommits.push(commit);
  }
  return false;
}

async function scanCommitHistory(options: {
  owner: string;
  repo: string;
  githubToken: string;
  pageSize: number;
  initialMode: "full" | "incremental";
  checkpointHeadOid: string | null;
  fetchFn: typeof fetch;
  sleepFn: (ms: number) => Promise<void>;
}): Promise<{
  mode: "full" | "incremental";
  pagesFetched: number;
  headOid: string;
  commits: CommitRecord[];
}> {
  const scan: HistoryScanState = {
    mode: options.initialMode,
    checkpointHeadOid: options.checkpointHeadOid,
    expectedNextOid: null,
    scannedCommits: [],
  };

  let pagesFetched = 0;
  let headOid = "";
  let cursor: string | null = null;

  while (true) {
    const page = await fetchHistoryPage({
      owner: options.owner,
      repo: options.repo,
      githubToken: options.githubToken,
      pageSize: options.pageSize,
      pinnedOid: headOid || null,
      cursor,
      fetchFn: options.fetchFn,
      sleepFn: options.sleepFn,
    });
    pagesFetched += 1;
    if (pagesFetched === 1) {
      headOid = page.headOid;
      scan.expectedNextOid = page.headOid;
    }

    if (appendPageCommits(scan, page.commits)) break;
    if (!page.hasNextPage || !page.endCursor) {
      // Reached root without hitting the checkpoint (history was rewritten); the commits
      // collected across this walk already cover the complete branch history.
      if (scan.mode === "incremental") scan.mode = "full";
      break;
    }
    cursor = page.endCursor;
  }

  return {
    mode: scan.mode,
    pagesFetched,
    headOid,
    commits: scan.scannedCommits,
  };
}

export async function syncContributors(
  options: SyncContributorsOptions,
): Promise<SyncContributorsResult> {
  const fetchFn = options.fetchFn ?? fetch;
  const sleepFn = options.sleepFn ?? defaultSleep;
  const now = (options.now ?? Date.now)();
  const pageSize = options.pageSize ?? DEFAULT_PAGE_SIZE;
  const fullSyncIntervalMs = options.fullSyncIntervalMs ?? DEFAULT_FULL_SYNC_INTERVAL_MS;
  const store = options.store ?? null;

  const checkpoint = options.forceFull ? null : await readSyncState(store);
  const initialMode =
    !checkpoint || now - checkpoint.fullSyncAt >= fullSyncIntervalMs ? "full" : "incremental";

  const scan = await scanCommitHistory({
    owner: options.owner,
    repo: options.repo,
    githubToken: options.githubToken,
    pageSize,
    initialMode,
    checkpointHeadOid: checkpoint?.headOid ?? null,
    fetchFn,
    sleepFn,
  });

  const baseEntries = scan.mode === "incremental" && checkpoint ? checkpoint.entries : [];
  const entries = applyCommitsToLedger(baseEntries, scan.commits);
  const contributors = projectContributors(entries);

  if (contributors.total === 0) {
    throw new Error(
      `Refusing to write empty contributor snapshot for ${options.owner}/${options.repo} (scanned ${scan.commits.length} commits)`,
    );
  }

  const nextState: ContributorsSyncState = {
    version: 1,
    headOid: scan.headOid,
    fullSyncAt: scan.mode === "full" || !checkpoint ? now : checkpoint.fullSyncAt,
    syncedAt: now,
    entries,
  };

  const cachedSnapshot: CachedValue<Contributors> = {
    fetchedAt: now,
    value: contributors,
  };

  let wroteKv = false;
  if (!options.dryRun && store) {
    // Write display snapshot before advancing checkpoint so a partial failure always retries.
    await store.put(CONTRIBUTORS_CACHE_KEY, JSON.stringify(cachedSnapshot));
    await store.put(CONTRIBUTORS_SYNC_STATE_KEY, JSON.stringify(nextState));
    wroteKv = true;
  }

  return {
    mode: scan.mode,
    pagesFetched: scan.pagesFetched,
    commitsScanned: scan.commits.length,
    headOid: scan.headOid,
    contributors,
    entries,
    wroteKv,
  };
}
