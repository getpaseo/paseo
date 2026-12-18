import { describe, expect, it, vi } from "vitest";

import { isAzureDevOpsStatusFacts } from "./azure-devops-facts.js";
import {
  AZURE_DEVOPS_API_VERSION,
  AZURE_DEVOPS_POLICY_API_VERSION,
  AZURE_DEVOPS_RESOURCE_ID,
  AzureDevOpsCliMissingError,
  AzureDevOpsAuthenticationError,
  createAzureDevOpsService,
  deriveReviewDecision,
  mapAzureMergeStatus,
  mapAzurePolicyState,
  mapAzurePrStatusState,
  toAzureMergeStrategy,
} from "./azure-devops-service.js";

const REMOTE = "https://dev.azure.com/acme/Platform/_git/web-api";

interface CapturedRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

type Responder = (request: CapturedRequest) => Response | Promise<Response>;

function json(body: unknown, status = 200, contentType = "application/json"): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": contentType },
  });
}

function html(body = "<html><body>Sign in</body></html>", status = 200): Response {
  return new Response(body, { status, headers: { "content-type": "text/html" } });
}

interface HarnessOptions {
  respond: Responder;
  env?: Record<string, string>;
  /** Token `az account get-access-token` prints; null/undefined means signed out. */
  azToken?: string | null;
  /** Whether `az` exists on PATH. */
  hasAz?: boolean;
  remoteUrl?: string;
  now?: () => number;
}

function createHarness(options: HarnessOptions) {
  const requests: CapturedRequest[] = [];
  const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries((init?.headers ?? {}) as Record<string, string>)) {
      headers[key.toLowerCase()] = value;
    }
    const request: CapturedRequest = {
      url,
      method: init?.method ?? "GET",
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    requests.push(request);
    return options.respond(request);
  });
  const env = options.env ?? {};
  const runCommand = vi.fn(async (): Promise<{ stdout: string; stderr: string }> => {
    if (options.azToken === null || options.azToken === undefined) {
      throw Object.assign(new Error("please run az login"), {
        code: 1,
        stderr: "please run az login",
      });
    }
    return { stdout: `${options.azToken}\n`, stderr: "" };
  });
  const resolveRemoteUrl = vi.fn(async () => options.remoteUrl ?? REMOTE);
  const service = createAzureDevOpsService({
    fetch: fetchFn,
    readEnv: (name) => env[name],
    resolveRemoteUrl,
    resolveAzPath: async () => (options.hasAz === false ? null : "/usr/local/bin/az"),
    runCommand,
    resolveCurrentBranch: async () => "feature/login",
    now: options.now,
  });
  return { service, requests, fetchFn, resolveRemoteUrl, runCommand };
}

function wiqlQuery(requests: CapturedRequest[]): string {
  const wiql = requests.find((request) => request.url.pathname.endsWith("/wit/wiql"));
  if (!wiql) {
    throw new Error("no work-item query was issued");
  }
  return (wiql.body as { query: string }).query;
}

function patAuth(pat: string): string {
  return `Basic ${Buffer.from(`:${pat}`).toString("base64")}`;
}

const BASE_PR = {
  pullRequestId: 42,
  codeReviewId: 42,
  status: "active",
  creationDate: "2026-06-26T09:00:00Z",
  closedDate: null,
  title: "Add sample feature",
  description: "Implements the sample feature",
  isDraft: false,
  mergeStatus: "succeeded",
  lastMergeSourceCommit: { commitId: "abc123" },
  lastMergeTargetCommit: { commitId: "def456" },
  sourceRefName: "refs/heads/feature/sample-change",
  targetRefName: "refs/heads/main",
  repository: { id: "repo-1", name: "web-api", project: { id: "proj-1", name: "Platform" } },
  forkSource: null,
  createdBy: { id: "user-1", displayName: "Ada Lovelace", uniqueName: "ada@example.com" },
  labels: [{ name: "enhancement" }],
  reviewers: [],
  autoCompleteSetBy: null,
  _links: {
    web: {
      href: "https://dev.azure.com/acme/Platform/_git/web-api/pullrequest/42",
    },
  },
};

const STATUSES = {
  value: [
    {
      id: 1,
      state: "succeeded",
      description: "Build succeeded",
      context: { name: "web-api", genre: "build" },
      targetUrl: "https://dev.azure.com/acme/Platform/_build/results?buildId=9001",
    },
    {
      id: 2,
      state: "failed",
      description: "Lint",
      context: { name: "Lint", genre: "continuous-integration/jenkins" },
      targetUrl: "https://ci.example.com/job/1",
    },
    {
      id: 3,
      state: "pending",
      description: "Integration tests",
      context: { name: "Integration" },
    },
  ],
};

const POLICIES = {
  value: [
    {
      evaluationId: "eval-a",
      status: "approved",
      configuration: {
        isBlocking: true,
        isEnabled: true,
        type: { id: "t1", displayName: "Minimum reviewers" },
      },
    },
    {
      evaluationId: "eval-b",
      status: "rejected",
      configuration: {
        isBlocking: true,
        isEnabled: true,
        type: { id: "t2", displayName: "Build validation" },
        settings: { displayName: "Build validation" },
      },
    },
    {
      evaluationId: "eval-c",
      status: "queued",
      configuration: {
        isBlocking: false,
        isEnabled: true,
        settings: { displayName: "Manual approval" },
      },
    },
    {
      evaluationId: "eval-disabled",
      status: "rejected",
      configuration: { isEnabled: false },
    },
  ],
};

const THREADS = {
  value: [
    {
      id: 1,
      status: "active",
      publishedDate: "2026-06-26T09:05:00Z",
      comments: [
        {
          id: 1,
          author: { id: "user-2", displayName: "Grace Hopper" },
          content: "Looks good overall",
          commentType: "text",
          publishedDate: "2026-06-26T09:05:00Z",
        },
      ],
    },
    {
      id: 2,
      status: "fixed",
      publishedDate: "2026-06-26T09:06:00Z",
      threadContext: {
        filePath: "/proj-1/repo-1/src/index.ts",
        rightFileStart: { line: 10 },
        rightFileEnd: { line: 12 },
      },
      comments: [
        {
          id: 1,
          author: { id: "user-3", displayName: "Alan Turing" },
          content: "Rename this",
          commentType: "text",
          publishedDate: "2026-06-26T09:06:00Z",
        },
        {
          id: 2,
          parentCommentId: 1,
          author: { id: "user-1", displayName: "Ada Lovelace" },
          content: "Done",
          commentType: "text",
          publishedDate: "2026-06-26T09:07:00Z",
        },
      ],
    },
    {
      id: 3,
      status: "active",
      comments: [{ id: 1, content: "deleted", isDeleted: true }],
    },
    {
      id: 4,
      status: "active",
      publishedDate: "2026-06-26T09:08:00Z",
      comments: [
        {
          id: 1,
          content: "Ada Lovelace voted 10",
          commentType: "system",
          publishedDate: "2026-06-26T09:08:00Z",
        },
        {
          id: 2,
          content: "Real discussion comment",
          commentType: "text",
          publishedDate: "2026-06-26T09:08:00Z",
        },
      ],
    },
    {
      id: -1,
      comments: [{ id: 1, content: "system", commentType: "system" }],
    },
  ],
};

function defaultResponder(overrides: Partial<Record<string, Responder>> = {}): Responder {
  return (request) => {
    const path = request.url.pathname;
    const method = request.method;
    const key = `${method} ${path}`;
    const override = overrides[key];
    if (override) return override(request);
    if (path.endsWith("/_apis/git/pullrequests")) {
      const status = request.url.searchParams.get("searchCriteria.status");
      // "all" lists include the open PR plus a closed historical one.
      return json({ count: 1, value: status === "all" ? [BASE_PR] : [BASE_PR] });
    }
    if (/\/pullRequests(\/\d+)?$/u.test(path)) {
      if (method === "PATCH") return json({ ...BASE_PR, ...(request.body as object) });
      return json(BASE_PR);
    }
    if (path.endsWith("/statuses")) return json(STATUSES);
    if (path.endsWith("/_apis/policy/evaluations")) return json(POLICIES);
    if (path.endsWith("/threads")) return json(THREADS);
    if (path.endsWith("/_apis/git/repositories/web-api")) {
      return json({ id: "repo-1", name: "web-api", defaultBranch: "refs/heads/main" });
    }
    if (path.endsWith("/_apis/wit/wiql")) return json({ workItems: [{ id: 101 }, { id: 102 }] });
    if (path.endsWith("/_apis/wit/workitemsbatch")) {
      return json({
        count: 2,
        value: [
          {
            id: 101,
            fields: {
              "System.Title": "Login button misaligned",
              "System.State": "Active",
              "System.StateCategory": "InProgress",
              "System.Tags": "ui; bug",
              "System.ChangedDate": "2026-06-26T10:00:00Z",
              "System.Description": "<p>On mobile</p>",
            },
            _links: { html: { href: "https://dev.azure.com/acme/Platform/_workitems/edit/101" } },
          },
          {
            id: 102,
            fields: {
              "System.Title": "Session expires too fast",
              "System.State": "Closed",
              "System.StateCategory": "Completed",
              "System.Tags": "auth",
              "System.ChangedDate": "2026-06-25T08:00:00Z",
            },
          },
        ],
      });
    }
    if (/\/_apis\/build\/builds\/\d+/u.test(path)) {
      return json({
        id: 9001,
        buildNumber: "20260626.1",
        status: "completed",
        result: "succeeded",
        definition: { name: "web-api-ci" },
        _links: {
          web: { href: "https://dev.azure.com/acme/Platform/_build/results?buildId=9001" },
        },
      });
    }
    return json({ message: `unexpected ${key}` }, 404);
  };
}

describe("Azure DevOps auth resolution", () => {
  it("uses a PAT from AZURE_DEVOPS_PAT as Basic auth", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "pat-secret" },
    });
    await service.listPullRequests({ cwd: "/repo" });
    expect(requests[0].headers.authorization).toBe(patAuth("pat-secret"));
  });

  it("falls back to AZURE_DEVOPS_EXT_PAT and then SYSTEM_ACCESSTOKEN", async () => {
    const ext = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_EXT_PAT: "ext-secret" },
    });
    await ext.service.listPullRequests({ cwd: "/repo" });
    expect(ext.requests[0].headers.authorization).toBe(patAuth("ext-secret"));

    const system = createHarness({
      respond: defaultResponder(),
      env: { SYSTEM_ACCESSTOKEN: "system-secret" },
    });
    await system.service.listPullRequests({ cwd: "/repo" });
    expect(system.requests[0].headers.authorization).toBe(patAuth("system-secret"));
  });

  it("sends no request when no credential is configured", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      azToken: null,
    });

    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(false);
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      AzureDevOpsAuthenticationError,
    );
    // Never speaks to a remote-derived host without a credential.
    expect(requests).toEqual([]);
  });

  it("explains how to configure credentials when none are available", async () => {
    const { service } = createHarness({ respond: defaultResponder() });
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toThrow(/AZURE_DEVOPS_PAT/);
  });

  it("sends a placeholder PAT as-is so a proxy can replace it on the wire", async () => {
    const { service, requests } = createHarness({
      respond: (request) => {
        expect(request.headers.authorization).toBe(patAuth("placeholder"));
        return defaultResponder()(request);
      },
      env: { AZURE_DEVOPS_PAT: "placeholder" },
    });

    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(true);
    expect(requests.length).toBeGreaterThan(0);
  });

  it("uses an az access token as Bearer auth when no PAT is set", async () => {
    const { service, requests, runCommand } = createHarness({
      respond: defaultResponder(),
      azToken: "cli-token",
    });

    await service.listPullRequests({ cwd: "/repo" });
    expect(requests[0].headers.authorization).toBe("Bearer cli-token");

    // Correct az invocation: the Azure DevOps resource id, and only the token.
    const [command, args] = runCommand.mock.calls[0] as unknown as [string, string[]];
    expect(command).toBe("/usr/local/bin/az");
    expect(args).toEqual([
      "account",
      "get-access-token",
      "--resource",
      AZURE_DEVOPS_RESOURCE_ID,
      "--query",
      "accessToken",
      "-o",
      "tsv",
    ]);
  });

  it("caches the az token until it nears expiry", async () => {
    let current = 0;
    const { service, runCommand } = createHarness({
      respond: defaultResponder(),
      azToken: "cli-token",
      now: () => current,
    });

    await service.listPullRequests({ cwd: "/repo" });
    await service.listPullRequests({ cwd: "/repo" });
    expect(runCommand).toHaveBeenCalledTimes(1);

    // Still well inside the hour: reuse.
    current = 30 * 60_000;
    await service.listPullRequests({ cwd: "/repo" });
    expect(runCommand).toHaveBeenCalledTimes(1);

    // Within the refresh skew of expiry: fetch a fresh token.
    current = 59 * 60_000 + 30_000;
    await service.listPullRequests({ cwd: "/repo" });
    expect(runCommand).toHaveBeenCalledTimes(2);
  });

  it("prefers a PAT over the az CLI so no process is spawned", async () => {
    const { service, requests, runCommand } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "pat-secret" },
      azToken: "cli-token",
    });

    await service.listPullRequests({ cwd: "/repo" });
    expect(requests[0].headers.authorization).toBe(patAuth("pat-secret"));
    expect(runCommand).not.toHaveBeenCalled();
  });

  it("reports cli_missing when az is absent and no PAT is set", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      hasAz: false,
    });

    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(false);
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      AzureDevOpsCliMissingError,
    );
    expect(requests).toEqual([]);
  });

  it("reports unauthenticated when az is installed but signed out", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      azToken: null,
    });

    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(false);
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      AzureDevOpsAuthenticationError,
    );
    expect(requests).toEqual([]);
  });

  it("treats a 401/403 with a credential as unauthenticated", async () => {
    const { service } = createHarness({
      respond: () => json({ message: "Unauthorized" }, 401),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(false);
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      AzureDevOpsAuthenticationError,
    );
  });

  it("treats a 203 HTML sign-in page as unauthenticated", async () => {
    const { service } = createHarness({
      respond: () => html("<html>Sign in</html>", 203),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(false);
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      AzureDevOpsAuthenticationError,
    );
  });

  it("treats a 200 HTML sign-in page as unauthenticated", async () => {
    const { service } = createHarness({
      respond: () => html(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toBeInstanceOf(
      AzureDevOpsAuthenticationError,
    );
  });
});

describe("Azure DevOps remote resolution", () => {
  it("uses a caller-supplied remoteUrl without spawning git", async () => {
    const { service, resolveRemoteUrl } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });

    await service.listPullRequests({ cwd: "/repo", remoteUrl: REMOTE });
    expect(resolveRemoteUrl).not.toHaveBeenCalled();

    // Omitting it falls back to the cwd lookup (and its cache).
    await service.listPullRequests({ cwd: "/repo" });
    expect(resolveRemoteUrl).toHaveBeenCalledTimes(1);
  });

  it("prefers remoteUrl over pollRemoteUrl for the current pull request", async () => {
    const { service, resolveRemoteUrl } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });

    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/sample-change",
      remoteUrl: REMOTE,
      pollRemoteUrl: "https://github.com/acme/repo.git",
    });
    expect(status?.number).toBe(42);
    expect(resolveRemoteUrl).not.toHaveBeenCalled();
  });

  it("honours an explicit null remoteUrl instead of loading git config", async () => {
    const { service, resolveRemoteUrl } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });

    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "x", remoteUrl: null }),
    ).resolves.toBeNull();
    expect(resolveRemoteUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["https://dev.azure.com/acme/Platform/_git/web-api", "acme", "Platform", "web-api"],
    ["https://acme@dev.azure.com/acme/Platform/_git/web-api.git", "acme", "Platform", "web-api"],
    ["https://acme.visualstudio.com/Platform/_git/web-api", "acme", "Platform", "web-api"],
    [
      "https://acme.visualstudio.com/DefaultCollection/Platform/_git/web-api",
      "acme",
      "Platform",
      "web-api",
    ],
    ["git@ssh.dev.azure.com:v3/acme/Platform/web-api", "acme", "Platform", "web-api"],
    ["ssh://git@ssh.dev.azure.com:22/v3/acme/Platform/web-api", "acme", "Platform", "web-api"],
  ])("resolves the %s remote shape", async (remote, org, project, repo) => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      remoteUrl: remote,
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await service.listPullRequests({ cwd: "/repo" });
    const request = requests[0];
    expect(request.url.hostname).toBe(
      org === "acme" && remote.includes("visualstudio") ? "acme.visualstudio.com" : "dev.azure.com",
    );
    expect(request.url.pathname).toContain(`/${project}/_apis/git/pullrequests`);
    expect(request.url.searchParams.get("api-version")).toBe(AZURE_DEVOPS_API_VERSION);
    expect(repo).toBe("web-api");
  });

  it("URL-encodes a project name with spaces in API paths", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      remoteUrl: "https://dev.azure.com/acme/My%20Project/_git/My%20Repo",
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await service.listPullRequests({ cwd: "/repo" });
    expect(requests[0].url.pathname).toContain("/My%20Project/_apis/git/pullrequests");
  });
});

describe("Azure DevOps pull request reads", () => {
  it("lists open pull requests with neutral summaries", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const pulls = await service.listPullRequests({ cwd: "/repo" });
    expect(pulls).toEqual([
      {
        number: 42,
        title: "Add sample feature",
        url: "https://dev.azure.com/acme/Platform/_git/web-api/pullrequest/42",
        state: "open",
        body: "Implements the sample feature",
        projectPath: "acme/Platform",
        baseRefName: "main",
        headRefName: "feature/sample-change",
        labels: ["enhancement"],
        updatedAt: "2026-06-26T09:00:00Z",
      },
    ]);
  });

  it("filters the open pull request list by query", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(service.listPullRequests({ cwd: "/repo", query: "sample" })).resolves.toHaveLength(
      1,
    );
    await expect(service.listPullRequests({ cwd: "/repo", query: "unrelated" })).resolves.toEqual(
      [],
    );
  });

  it("reads a single pull request and its head ref", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(service.getPullRequest({ cwd: "/repo", number: 42 })).resolves.toMatchObject({
      number: 42,
      headRefName: "feature/sample-change",
      baseRefName: "main",
    });
    await expect(service.getPullRequestHeadRef({ cwd: "/repo", number: 42 })).resolves.toBe(
      "feature/sample-change",
    );
  });

  it("builds a same-repository checkout target from the source branch", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(
      service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 42 }),
    ).resolves.toEqual({
      number: 42,
      baseRefName: "main",
      headRefName: "feature/sample-change",
      checkoutRefs: [{ remoteName: "origin", remoteRef: "refs/heads/feature/sample-change" }],
      headOwnerLogin: "Ada Lovelace",
      headRepositorySshUrl: null,
      headRepositoryUrl: null,
      isCrossRepository: false,
    });
  });

  it("detects a fork pull request from forkSource and exposes its clone URLs", async () => {
    const { service } = createHarness({
      respond: defaultResponder({
        "GET /acme/Platform/_apis/git/pullrequests": () =>
          json({
            value: [
              {
                ...BASE_PR,
                forkSource: {
                  isFork: true,
                  branch: "refs/heads/feature/sample-change",
                  repository: {
                    id: "repo-2",
                    name: "web-api",
                    webUrl: "https://acme.visualstudio.com/Platform/_git/web-api-fork",
                    sshUrl: "git@ssh.dev.azure.com:v3/acme/Platform/web-api-fork",
                    remoteUrl: "https://acme.visualstudio.com/Platform/_git/web-api-fork",
                  },
                },
              },
            ],
          }),
        "GET /acme/Platform/_apis/git/repositories/web-api/pullRequests/42": () =>
          json({
            ...BASE_PR,
            forkSource: {
              isFork: true,
              repository: {
                id: "repo-2",
                name: "web-api",
                webUrl: "https://acme.visualstudio.com/Platform/_git/web-api-fork",
                sshUrl: "git@ssh.dev.azure.com:v3/acme/Platform/web-api-fork",
              },
            },
          }),
      }),
      env: { AZURE_DEVOPS_PAT: "p" },
      remoteUrl: "https://dev.azure.com/acme/Platform/_git/web-api",
    });

    const target = await service.getPullRequestCheckoutTarget({ cwd: "/repo", number: 42 });
    expect(target.isCrossRepository).toBe(true);
    expect(target.headRepositoryUrl).toBe(
      "https://acme.visualstudio.com/Platform/_git/web-api-fork",
    );
    expect(target.headRepositorySshUrl).toBe("git@ssh.dev.azure.com:v3/acme/Platform/web-api-fork");
    expect(target.checkoutRefs).toEqual([
      { remoteName: "origin", remoteRef: "refs/heads/feature/sample-change" },
    ]);
  });

  it("exposes refs/pull/N/head as the default checkout ref", () => {
    const { service } = createHarness({ respond: defaultResponder() });
    expect(service.defaultCheckoutRefs?.({ changeRequestNumber: 42, headRef: "feature" })).toEqual([
      { remoteName: "origin", remoteRef: "refs/pull/42/head" },
      { remoteName: "upstream", remoteRef: "refs/pull/42/head" },
    ]);
  });
});

describe("Azure DevOps current pull request status", () => {
  it("maps merge facts, reviewer votes, checks and policies", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/sample-change",
    });
    expect(status).not.toBeNull();
    expect(status?.number).toBe(42);
    expect(status?.state).toBe("open");
    expect(status?.mergeable).toBe("MERGEABLE");
    expect(status?.isDraft).toBe(false);
    expect(status?.isMerged).toBe(false);
    expect(status?.headSha).toBe("abc123");
    expect(status?.checksStatus).toBe("failure");
    expect(status?.checks.map((check) => [check.name, check.status])).toEqual([
      ["Build succeeded", "success"],
      ["Lint", "failure"],
      ["Integration tests", "pending"],
      ["Minimum reviewers", "success"],
      ["Build validation", "failure"],
      ["Manual approval", "pending"],
    ]);
    const manual = status?.checks.find((check) => check.name === "Manual approval");
    expect(manual?.traits).toContain("manual");
    expect(status?.reviewDecision).toBeNull();
    expect(isAzureDevOpsStatusFacts(status?.forgeSpecific)).toBe(true);
    expect(status?.forgeSpecific).toMatchObject({
      forge: "azure-devops",
      mergeable: "MERGEABLE",
      state: "open",
      hasMerged: false,
      autoCompleteEnabled: false,
    });
  });

  it("addresses policy evaluations by CodeReview artifact on a preview api-version", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/sample-change" });

    const policy = requests.find((request) =>
      request.url.pathname.endsWith("/_apis/policy/evaluations"),
    );
    expect(policy).toBeDefined();
    // The artifact URI keeps literal slashes; percent-encoding them is rejected
    // as a malformed artifact id.
    expect(policy?.url.searchParams.get("artifactId")).toBe(
      "vstfs:///CodeReview/CodeReviewId/proj-1/42",
    );
    expect(policy?.url.searchParams.get("api-version")).toBe(AZURE_DEVOPS_POLICY_API_VERSION);
    // Everything else stays on the released api-version.
    const prs = requests.find((request) =>
      request.url.pathname.endsWith("/_apis/git/pullrequests"),
    );
    expect(prs?.url.searchParams.get("api-version")).toBe(AZURE_DEVOPS_API_VERSION);
  });

  it("skips policy evaluations when the payload carries no project id", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder({
        "GET /acme/Platform/_apis/git/pullrequests": () =>
          json({ value: [{ ...BASE_PR, repository: { id: "repo-1", name: "web-api" } }] }),
      }),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/sample-change" });
    expect(
      requests.some((request) => request.url.pathname.endsWith("/_apis/policy/evaluations")),
    ).toBe(false);
  });

  it("maps reviewer votes to review decisions", () => {
    expect(deriveReviewDecision([{ vote: 10 }])).toBe("approved");
    expect(deriveReviewDecision([{ vote: 5 }])).toBe("approved");
    expect(deriveReviewDecision([{ vote: -10 }])).toBe("changes_requested");
    expect(deriveReviewDecision([{ vote: -5 }])).toBe("changes_requested");
    expect(deriveReviewDecision([{ vote: 0 }])).toBeNull();
    expect(deriveReviewDecision([{ vote: 0, hasDeclined: true }])).toBe("changes_requested");
    expect(deriveReviewDecision([{ vote: 10 }, { vote: -10 }])).toBe("changes_requested");
  });

  it("reports an enabled auto-complete as a merge fact", async () => {
    const { service } = createHarness({
      respond: defaultResponder({
        "GET /acme/Platform/_apis/git/pullrequests": () =>
          json({
            value: [
              {
                ...BASE_PR,
                autoCompleteSetBy: { id: "user-1" },
                completionOptions: { mergeStrategy: "squash" },
              },
            ],
          }),
      }),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/sample-change",
    });
    expect(isAzureDevOpsStatusFacts(status?.forgeSpecific)).toBe(true);
    if (isAzureDevOpsStatusFacts(status?.forgeSpecific)) {
      expect(status.forgeSpecific.autoCompleteEnabled).toBe(true);
      expect(status.forgeSpecific.autoCompleteStrategy).toBe("squash");
    }
  });

  it("marks a conflicting merge status", async () => {
    const { service } = createHarness({
      respond: defaultResponder({
        "GET /acme/Platform/_apis/git/pullrequests": () =>
          json({ value: [{ ...BASE_PR, mergeStatus: "conflicts" }] }),
      }),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/sample-change",
    });
    expect(status?.mergeable).toBe("CONFLICTING");
  });

  it("returns null when no open pull request matches the branch", async () => {
    const { service } = createHarness({
      respond: defaultResponder({
        "GET /acme/Platform/_apis/git/pullrequests": () => json({ value: [] }),
      }),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(
      service.getCurrentPullRequestStatus({ cwd: "/repo", headRef: "feature/missing" }),
    ).resolves.toBeNull();
  });

  it("matches a closed pull request by head SHA", async () => {
    const { service } = createHarness({
      respond: (request) => {
        if (request.url.pathname.endsWith("/_apis/git/pullrequests")) {
          const status = request.url.searchParams.get("searchCriteria.status");
          if (status === "all") {
            return json({
              value: [{ ...BASE_PR, status: "completed", mergeStatus: "succeeded" }],
            });
          }
          return json({ value: [] });
        }
        return defaultResponder()(request);
      },
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const status = await service.getCurrentPullRequestStatus({
      cwd: "/repo",
      headRef: "feature/sample-change",
      headSha: "abc123",
    });
    expect(status?.state).toBe("merged");
    expect(status?.isMerged).toBe(true);
  });
});

describe("Azure DevOps mapping helpers", () => {
  it("maps policy and status states onto the neutral enum", () => {
    expect(mapAzurePolicyState("approved")).toBe("success");
    expect(mapAzurePolicyState("rejected")).toBe("failure");
    expect(mapAzurePolicyState("notApplicable")).toBe("skipped");
    expect(mapAzurePolicyState("queued")).toBe("pending");
    expect(mapAzurePrStatusState("succeeded")).toBe("success");
    expect(mapAzurePrStatusState("error")).toBe("failure");
    expect(mapAzurePrStatusState("failed")).toBe("failure");
    expect(mapAzurePrStatusState("notApplicable")).toBe("skipped");
    expect(mapAzurePrStatusState("pending")).toBe("pending");
  });

  it("maps merge strategy and merge status", () => {
    expect(toAzureMergeStrategy("merge")).toBe("noFastForward");
    expect(toAzureMergeStrategy("squash")).toBe("squash");
    expect(toAzureMergeStrategy("rebase")).toBe("rebaseMerge");
    expect(mapAzureMergeStatus("succeeded")).toBe("MERGEABLE");
    expect(mapAzureMergeStatus("conflicts")).toBe("CONFLICTING");
    expect(mapAzureMergeStatus("rejectedByPolicy")).toBe("UNKNOWN");
    expect(mapAzureMergeStatus(undefined)).toBe("UNKNOWN");
  });
});

describe("Azure DevOps pull request timeline", () => {
  it("maps threads, inline locations and resolved status", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "acme",
      repoName: "Platform",
    });
    expect(timeline.error).toBeNull();
    // Deleted comments, the system thread, and Azure system comments (votes,
    // reviewer joins, status changes) are dropped; real discussion is kept.
    expect(timeline.items).toHaveLength(4);
    expect(timeline.items.map((item) => item.body)).not.toContain("Ada Lovelace voted 10");
    expect(timeline.items.map((item) => item.body)).toContain("Real discussion comment");
    expect(timeline.items[0]).toMatchObject({
      kind: "comment",
      author: "Grace Hopper",
      body: "Looks good overall",
    });
    const inline = timeline.items.find((item) => item.id === "thread-2-comment-1");
    expect(inline).toMatchObject({
      kind: "comment",
      author: "Alan Turing",
      threadId: "thread-2",
      threadIsResolved: true,
      location: {
        path: "src/index.ts",
        startLine: 10,
        line: 12,
        isResolved: true,
      },
    });
    expect(timeline.truncated).toBe(false);
  });

  it("returns a classified error when the thread read is forbidden", async () => {
    const { service } = createHarness({
      respond: (request) => {
        if (request.url.pathname.endsWith("/threads")) return json({ message: "no" }, 403);
        return defaultResponder()(request);
      },
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 42,
      repoOwner: "acme",
      repoName: "Platform",
    });
    expect(timeline.error?.kind).toBe("forbidden");
  });

  it("returns not_found for a missing pull request", async () => {
    const { service } = createHarness({
      respond: (request) => {
        if (request.url.pathname.endsWith("/threads")) return json({ message: "not found" }, 404);
        return defaultResponder()(request);
      },
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const timeline = await service.getPullRequestTimeline({
      cwd: "/repo",
      prNumber: 999,
      repoOwner: "acme",
      repoName: "Platform",
    });
    expect(timeline.error?.kind).toBe("not_found");
  });
});

describe("Azure DevOps check details", () => {
  it("reads a PR status by check-run id", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const details = await service.getCheckDetails({
      cwd: "/repo",
      checkRunId: 1,
      changeRequestNumber: 42,
    });
    expect(details).toMatchObject({
      checkRunId: 1,
      name: "Build succeeded",
      status: "succeeded",
      conclusion: "success",
      url: "https://dev.azure.com/acme/Platform/_build/results?buildId=9001",
    });
  });

  it("reads a build run by workflow-run id", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const details = await service.getCheckDetails({
      cwd: "/repo",
      workflowRunId: 9001,
      changeRequestNumber: 42,
    });
    expect(details).toMatchObject({
      checkRunId: 9001,
      workflowRunId: 9001,
      name: "web-api-ci",
      conclusion: "success",
    });
  });
});

describe("Azure DevOps work items", () => {
  it("lists open work items as issues", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const issues = await service.listIssues({ cwd: "/repo" });
    expect(issues).toEqual([
      {
        number: 101,
        title: "Login button misaligned",
        url: "https://dev.azure.com/acme/Platform/_workitems/edit/101",
        state: "open",
        body: "<p>On mobile</p>",
        projectPath: "acme/Platform",
        labels: ["ui", "bug"],
        updatedAt: "2026-06-26T10:00:00Z",
      },
      {
        number: 102,
        title: "Session expires too fast",
        url: "https://dev.azure.com/acme/Platform/_workitems/edit/102",
        state: "closed",
        body: null,
        projectPath: "acme/Platform",
        labels: ["auth"],
        updatedAt: "2026-06-25T08:00:00Z",
      },
    ]);
    expect(wiqlQuery(requests)).toContain("FROM WorkItems");
  });

  it("degrades a work-item 401 to an empty list", async () => {
    const { service } = createHarness({
      respond: (request) => {
        if (request.url.pathname.includes("/_apis/wit/")) {
          return json({ message: "Unauthorized" }, 401);
        }
        return defaultResponder()(request);
      },
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(service.listIssues({ cwd: "/repo" })).resolves.toEqual([]);
  });

  it("filters issues by title query", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const issues = await service.listIssues({ cwd: "/repo", query: "login" });
    expect(issues.map((issue) => issue.number)).toEqual([101]);
  });
});

describe("Azure DevOps search", () => {
  it("searches work items and pull requests, sorted by recency", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const result = await service.searchIssuesAndPrs({ cwd: "/repo", query: "sample" });
    expect(result.authState).toBe("authenticated");
    expect(result.featuresEnabled).toBe(true);
    const kinds = result.items.map((item) => [item.kind, item.number]);
    expect(kinds).toContainEqual(["issue", 101]);
    expect(kinds).toContainEqual(["change_request", 42]);
    expect(wiqlQuery(requests)).toContain("CONTAINS 'sample'");
  });

  it("escapes single quotes in the WIQL query", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await service.searchIssuesAndPrs({ cwd: "/repo", query: "it's" });
    expect(wiqlQuery(requests)).toContain("CONTAINS 'it''s'");
  });

  it("degrades gracefully when the token lacks work-item scope", async () => {
    const { service } = createHarness({
      respond: (request) => {
        if (request.url.pathname.includes("/_apis/wit/"))
          return json({ message: "forbidden" }, 403);
        return defaultResponder()(request);
      },
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const result = await service.searchIssuesAndPrs({ cwd: "/repo", query: "sample" });
    expect(result.items.map((item) => item.kind)).not.toContain("issue");
    expect(result.items.map((item) => item.kind)).toContain("change_request");
  });

  it("reports unauthenticated when the pull-request half fails auth", async () => {
    const { service } = createHarness({
      respond: () => json({ message: "Unauthorized" }, 401),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    // Work items are best-effort (they degrade to an empty list), so the PR
    // half is what decides the search's auth state.
    const result = await service.searchIssuesAndPrs({ cwd: "/repo", query: "sample" });
    expect(result.authState).toBe("unauthenticated");
    expect(result.featuresEnabled).toBe(false);
    expect(result.items).toEqual([]);
  });

  it("throws a non-auth failure from the pull-request half", async () => {
    const { service } = createHarness({
      respond: (request) => {
        if (request.url.pathname.endsWith("/_apis/git/pullrequests")) {
          return json({ message: "boom" }, 500);
        }
        return defaultResponder()(request);
      },
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(service.searchIssuesAndPrs({ cwd: "/repo", query: "sample" })).rejects.toThrow(
      /boom/,
    );
  });
});

describe("Azure DevOps mutations", () => {
  it("creates a pull request from head to base", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    const created = await service.createPullRequest({
      cwd: "/repo",
      title: "My change",
      head: "feature/sample-change",
      base: "main",
      body: "Body",
    });
    expect(created).toEqual({
      url: "https://dev.azure.com/acme/Platform/_git/web-api/pullrequest/42",
      number: 42,
    });
    const post = requests.find(
      (request) => request.method === "POST" && request.url.pathname.endsWith("/pullRequests"),
    );
    expect(post?.body).toEqual({
      sourceRefName: "refs/heads/feature/sample-change",
      targetRefName: "refs/heads/main",
      title: "My change",
      description: "Body",
    });
  });

  it("refuses to create a pull request from the default branch", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(
      service.createPullRequest({ cwd: "/repo", title: "x", head: "main", base: "main" }),
    ).rejects.toThrow(/default branch/);
  });

  it("completes a pull request with the chosen merge strategy", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(
      service.mergePullRequest({ cwd: "/repo", prNumber: 42, mergeMethod: "squash" }),
    ).resolves.toEqual({ success: true });
    const patch = requests.find((request) => request.method === "PATCH");
    expect(patch?.body).toMatchObject({
      status: "completed",
      lastMergeSourceCommit: { commitId: "abc123" },
      completionOptions: { mergeStrategy: "squash" },
    });
  });

  it("refuses to merge a conflicting pull request", async () => {
    const { service } = createHarness({
      respond: defaultResponder({
        "GET /acme/Platform/_apis/git/repositories/web-api/pullRequests/42": () =>
          json({ ...BASE_PR, mergeStatus: "conflicts" }),
      }),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(
      service.mergePullRequest({ cwd: "/repo", prNumber: 42, mergeMethod: "merge" }),
    ).rejects.toThrow(/conflicts/);
  });

  it("enables auto-complete with the merge strategy", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(
      service.enablePullRequestAutoMerge({ cwd: "/repo", prNumber: 42, mergeMethod: "merge" }),
    ).resolves.toEqual({ success: true });
    const patch = requests.find((request) => request.method === "PATCH");
    expect(patch?.body).toMatchObject({
      autoCompleteSetBy: { id: "@me" },
      completionOptions: { mergeStrategy: "noFastForward" },
    });
  });

  it("disables auto-complete by clearing the identity", async () => {
    const { service, requests } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await expect(
      service.disablePullRequestAutoMerge({ cwd: "/repo", prNumber: 42 }),
    ).resolves.toEqual({ success: true });
    const patch = requests.find((request) => request.method === "PATCH");
    expect(patch?.body).toEqual({ autoCompleteSetBy: null });
  });
});

describe("Azure DevOps lifecycle", () => {
  it("invalidates a cached remote identity for a cwd", async () => {
    let remote = REMOTE;
    const respond = defaultResponder();
    const fetchFn = vi.fn(async (input: string, init?: RequestInit) => {
      const request = {
        url: new URL(input),
        method: init?.method ?? "GET",
        headers: {},
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
      };
      return respond(request);
    });
    const resolveRemoteUrl = vi.fn(async () => remote);
    const service = createAzureDevOpsService({
      fetch: fetchFn,
      resolveRemoteUrl,
      readEnv: (name) => (name === "AZURE_DEVOPS_PAT" ? "p" : undefined),
    });
    await service.listPullRequests({ cwd: "/repo" });
    await service.listPullRequests({ cwd: "/repo" });
    expect(resolveRemoteUrl).toHaveBeenCalledTimes(1);
    remote = "https://dev.azure.com/acme/Platform/_git/web-api";
    service.invalidate({ cwd: "/repo" });
    await service.listPullRequests({ cwd: "/repo" });
    expect(resolveRemoteUrl).toHaveBeenCalledTimes(2);
  });

  it("throws when the working directory has no Azure DevOps origin", async () => {
    const service = createAzureDevOpsService({
      fetch: async () => json({}),
      resolveRemoteUrl: async () => "https://github.com/acme/repo",
      readEnv: () => undefined,
    });
    await expect(service.listPullRequests({ cwd: "/repo" })).rejects.toThrow(/Azure DevOps origin/);
    await expect(service.isAuthenticated({ cwd: "/repo" })).resolves.toBe(false);
  });

  it("disposes cached state", async () => {
    const { service } = createHarness({
      respond: defaultResponder(),
      env: { AZURE_DEVOPS_PAT: "p" },
    });
    await service.listPullRequests({ cwd: "/repo" });
    service.dispose?.();
    await expect(service.listPullRequests({ cwd: "/repo" })).resolves.toHaveLength(1);
  });
});
