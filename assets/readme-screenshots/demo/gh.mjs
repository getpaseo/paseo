#!/usr/bin/env node
// Stands in for the GitHub CLI on the demo hosts. It answers the read-only queries the daemon
// makes with the sample pull requests below, and never talks to GitHub.
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const REPOS = {
  "getpaseo/paseo": [
    {
      number: 3981,
      branch: "feat/homepage",
      title: "Rebuild the homepage around live Paseo workflows",
    },
    {
      number: 3974,
      branch: "feat/semantic-permissions",
      title: "Design semantic permission system",
    },
  ],
  "acme/storefront": [
    { number: 761, branch: "feat/search-suggestions", title: "Suggest products while typing" },
    { number: 750, branch: "fix/cart-between-visits", title: "Keep the cart between visits" },
  ],
};
const CHECKS = [
  "app-tests",
  "build-desktop",
  "format",
  "lint",
  "server-tests (linux)",
  "server-tests (macos)",
  "typecheck",
  "website",
];

const args = process.argv.slice(2);
const command = args.slice(0, 2).join(" ");
const text = args.join(" ");
const print = (value) => process.stdout.write(JSON.stringify(value));
const time = (minutes) => new Date(Date.now() - minutes * 60_000).toISOString();

const check = (repo) => (name, index) => ({
  __typename: "CheckRun",
  name,
  status: "COMPLETED",
  conclusion: "SUCCESS",
  startedAt: time(14),
  completedAt: time(14 - 2 - (index % 5)),
  detailsUrl: `https://github.com/${repo}/actions/runs/1/job/${index + 1}`,
  workflowName: "CI",
});

function pullRequest(repo, { number, branch, title }) {
  return {
    number,
    title,
    url: `https://github.com/${repo}/pull/${number}`,
    state: "OPEN",
    isDraft: false,
    baseRefName: "main",
    headRefName: branch,
    headRefOid: "",
    updatedAt: time(3),
    mergedAt: null,
    reviewDecision: "APPROVED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "CLEAN",
    headRepositoryOwner: { login: repo.split("/")[0] },
    autoMergeRequest: null,
    viewerCanEnableAutoMerge: false,
    viewerCanDisableAutoMerge: false,
    viewerCanMergeAsAdmin: true,
    viewerCanUpdateBranch: true,
    isMergeQueueEnabled: false,
    isInMergeQueue: false,
  };
}

const repository = (repo) => ({
  owner: { login: repo.split("/")[0] },
  name: repo.split("/")[1],
  defaultBranchRef: { name: "main" },
  isFork: false,
  parent: null,
  autoMergeAllowed: true,
  mergeCommitAllowed: false,
  squashMergeAllowed: true,
  rebaseMergeAllowed: false,
  viewerDefaultMergeMethod: "SQUASH",
});

const rateLimit = { limit: 5000, remaining: 4900, resetAt: time(-50) };

/** Starts each workspace's part of a batch query. */
const BATCH_ALIAS = /\b(?:t|origin)\d+\s*:\s*repository\s*\(/;

/** The daemon asks about many workspaces in one query, with one `tN` alias per workspace. */
function batch(query) {
  const data = { rateLimit };
  const parts = query.split(new RegExp(`(?=${BATCH_ALIAS.source})`)).slice(1);
  for (const part of parts) {
    const alias = part.match(/^\w+/)[0];
    const owner = part.match(/\bowner\s*:\s*"([^"]+)"/)?.[1];
    const name = part.match(/\bname\s*:\s*"([^"]+)"/)?.[1];
    const repo = `${owner}/${name}`;
    const requests = REPOS[repo] ?? [];
    const branch = part.match(/\bheadRefName\s*:\s*"([^"]+)"/)?.[1];
    const number = Number(part.match(/\bpullRequest\s*\(\s*number\s*:\s*(\d+)/)?.[1]);
    if (!owner || !name || (alias.startsWith("t") && !branch && !number)) unanswered(part);
    data[alias] = repository(repo);
    if (branch) {
      const nodes = requests
        .filter((pr) => pr.branch === branch)
        .map((pr) => pullRequest(repo, pr));
      data[alias].pullRequests = { nodes };
    }
    if (number) {
      const nodes = CHECKS.map(check(repo));
      data[alias].pullRequest = {
        commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes } } } }] },
      };
    }
  }
  return { data };
}

/** Records a query the samples do not cover. The staging script fails when it finds one. */
function unanswered(query) {
  if (process.env.DEMO_GH_LOG)
    appendFileSync(process.env.DEMO_GH_LOG, `${process.cwd()} ${query}\n`);
  process.stderr.write(`The demo gh does not answer: ${query}\n`);
  process.exit(1);
}

const field = (name) => args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1);
const emptyPage = { nodes: [], pageInfo: { hasNextPage: false } };

/** `gh pr view` and `gh repo view` print only the fields named after --json. */
function printFields(source) {
  const fields = args[args.indexOf("--json") + 1].split(",");
  print(Object.fromEntries(fields.map((name) => [name, source[name] ?? null])));
}

function currentPullRequest() {
  const git = (...gitArgs) => execFileSync("git", gitArgs, { encoding: "utf8" }).trim();
  const repo = git("config", "remote.origin.url").match(/github\.com\/(.+)\.git$/)?.[1];
  const branch = git("branch", "--show-current");
  const pr = REPOS[repo]?.find((candidate) => candidate.branch === branch);
  if (!pr) {
    process.stderr.write(`no pull requests found for branch "${branch}"\n`);
    process.exit(1);
  }
  const headRefOid = git("rev-parse", "HEAD");
  return { ...pullRequest(repo, pr), headRefOid, statusCheckRollup: CHECKS.map(check(repo)) };
}

if (args[0] === "--version") {
  process.stdout.write("gh version 2.83.0 (2026-11-04)\n");
} else if (command === "pr view" && args.includes("--json")) {
  printFields(currentPullRequest());
} else if (command === "repo view" && args.includes("--json")) {
  printFields(repository(args[2]));
} else if (command === "auth status" || text.includes("--silent user")) {
  process.exit(0);
} else if (command === "api rate_limit") {
  print({
    resources: {
      graphql: { limit: 5000, remaining: 4900, reset: Math.floor(Date.now() / 1000) + 3000 },
    },
  });
} else if (command === "api graphql" && BATCH_ALIAS.test(text)) {
  print(batch(field("query")));
} else if (command === "api graphql" && field("number")) {
  const repo = `${field("owner")}/${field("name")}`;
  const pr = REPOS[repo]?.find(({ number }) => number === Number(field("number")));
  const page = { reviews: emptyPage, comments: emptyPage, reviewThreads: emptyPage };
  print({
    data: {
      repository: { ...repository(repo), pullRequest: { ...pullRequest(repo, pr), ...page } },
    },
  });
} else {
  unanswered(text);
}
