import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { writeFile as writeFileAsync } from "fs/promises";
import { createServer } from "node:http";
import { createTempDirSync, removeTempDirSync } from "../test-utils/temp-dir.js";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import {
  capturePrCheckoutState,
  createPullRequest,
  getCurrentBranch,
  resolveCheckoutDiffBase,
} from "./checkout-git.js";
import { createGitHubService } from "../services/github-service.js";
import * as queue from "./git-repository-queue.js";
import { flushGitCommandTrace } from "./git-command-trace.js";

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();
  return { ...actual, writeFile: vi.fn(actual.writeFile) };
});

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function initializeRepo(root: string, name: string) {
  const repo = join(root, name);
  const remote = join(root, `${name}.git`);
  git(root, "init", "-b", "main", repo);
  git(repo, "config", "user.name", "Test");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "commit", "--allow-empty", "-m", "base");
  git(root, "init", "--bare", remote);
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-u", "origin", "main");
  return { repo, remote };
}

it("queues approved pushes and tracking updates together behind a fetch", async () => {
  const root = createTempDirSync("paseo-pr-queue-", { cleanup: "manual" });
  const queued = vi.spyOn(queue, "runGitRepositoryOperation");
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const { repo, remote } = initializeRepo(root, "parent");
    git(repo, "switch", "-c", "feature");
    git(repo, "commit", "--allow-empty", "-m", "Approved");
    const approved = await capturePrCheckoutState(repo, "main");
    const fetch = queue.runBackgroundGitRepositoryOperation(repo, () => paused);
    const create = createPullRequest(
      repo,
      {
        title: "Approved",
        head: approved.head,
        base: approved.base,
        approvedHeadSha: approved.headSha,
        approvedPushUrls: approved.pushUrls,
        approvedOriginConfig: approved.originConfig,
      },
      {
        ...createGitHubService(),
        createPullRequest: async () => ({ url: "https://example.com/pull/1", number: 1 }),
      },
    );
    try {
      await vi.waitFor(() => expect(queued).toHaveBeenCalledWith(repo, expect.any(Function)), {
        timeout: 5000,
      });
      expect(git(remote, "branch", "--list", "feature")).toBe("");
      const next = queue.runBackgroundGitRepositoryOperation(repo, async () =>
        git(repo, "rev-parse", "refs/remotes/origin/feature"),
      );
      release();
      expect(await next).toBe(approved.headSha);
      expect(git(remote, "rev-parse", "refs/heads/feature")).toBe(approved.headSha);
    } finally {
      release();
      await Promise.all([fetch, create]);
    }
  } finally {
    queued.mockRestore();
    removeTempDirSync(root);
  }
});

it.each(["branch-tag-collision", "equals-in-url"])(
  "preserves approved push identity for %s",
  async (scenario) => {
    const root = createTempDirSync("paseo-pr-identity-", { cleanup: "manual" });
    try {
      const { repo, remote } = initializeRepo(
        root,
        scenario === "equals-in-url" ? "parent=destination" : "parent",
      );
      git(repo, "tag", "feature");
      git(repo, "switch", "-c", "feature");
      git(repo, "commit", "--allow-empty", "-m", "Approved");
      git(repo, "config", "remote.origin.proxy", "");
      const approved = await capturePrCheckoutState(repo, "main");
      expect(approved.head).toBe("feature");
      let createdHead = "";
      await createPullRequest(
        repo,
        {
          title: "Approved",
          head: approved.head,
          base: approved.base,
          approvedHeadSha: approved.headSha,
          approvedPushUrls: approved.pushUrls,
          approvedOriginConfig: approved.originConfig,
        },
        {
          ...createGitHubService(),
          createPullRequest: async (input) => {
            createdHead = input.head;
            return { url: "https://example.com/pull/1", number: 1 };
          },
        },
      );
      expect(createdHead).toBe("feature");
      expect(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature")).toBe(
        approved.headSha,
      );
      expect(git(repo, "config", "branch.feature.merge")).toBe("refs/heads/feature");
      expect(() =>
        git(root, "--git-dir", remote, "rev-parse", "refs/heads/heads/feature"),
      ).toThrow();
    } finally {
      removeTempDirSync(root);
    }
  },
);

it.each(["publish", "destinations/publish"])(
  "pushes to the relative path %s rather than a same-named remote",
  async (path) => {
    const root = createTempDirSync("paseo-pr-relative-push-", { cleanup: "manual" });
    try {
      const { repo } = initializeRepo(root, "parent");
      const { remote: other } = initializeRepo(root, "other");
      const destination = join(repo, path);
      git(repo, "init", "--bare", destination);
      git(repo, "config", "remote.origin.pushurl", path);
      git(repo, "remote", "add", path, other);
      git(repo, "switch", "-c", "feature");
      git(repo, "commit", "--allow-empty", "-m", "Approved");
      const approved = await capturePrCheckoutState(repo, "main");
      expect(approved.pushUrls).toEqual([path]);
      git(repo, "commit", "--allow-empty", "-m", "Not approved");
      writeFileSync(
        join(repo, ".git", "hooks", "pre-push"),
        '#!/bin/sh\nprintf "%s\\n%s\\n" "$1" "$2" > hook-args\n',
        { mode: 0o755 },
      );

      await createPullRequest(
        repo,
        {
          title: "Approved",
          head: approved.head,
          base: approved.base,
          approvedHeadSha: approved.headSha,
          approvedPushUrls: approved.pushUrls,
          approvedOriginConfig: approved.originConfig,
        },
        {
          ...createGitHubService(),
          createPullRequest: async () => ({ url: "https://example.com/pull/1", number: 1 }),
        },
      );
      expect(
        git(
          root,
          "--git-dir",
          destination,
          "for-each-ref",
          "--format=%(objectname)",
          "refs/heads/feature",
        ),
      ).toBe(approved.headSha);
      expect(git(root, "--git-dir", other, "for-each-ref", "refs/heads/feature")).toBe("");
      expect(readFileSync(join(repo, "hook-args"), "utf8")).toBe(`origin\n${path}\n`);
    } finally {
      removeTempDirSync(root);
    }
  },
);

it("pushes the approved SHA to a home-relative destination, not a checkout-relative lookalike", async () => {
  const root = createTempDirSync("paseo-pr-home-push-", { cleanup: "manual" });
  try {
    const { repo, remote } = initializeRepo(root, "parent");
    const lookalike = join(repo, "~", "parent.git");
    git(repo, "init", "--bare", lookalike);
    git(repo, "config", "remote.origin.pushurl", "~/parent.git");
    git(repo, "switch", "-c", "feature");
    git(repo, "commit", "--allow-empty", "-m", "Approved");
    vi.stubEnv("HOME", root);
    const approved = await capturePrCheckoutState(repo, "main");
    expect(approved.pushUrls).toEqual(["~/parent.git"]);
    git(repo, "commit", "--allow-empty", "-m", "Not approved");

    await createPullRequest(
      repo,
      {
        title: "Approved",
        head: approved.head,
        base: approved.base,
        approvedHeadSha: approved.headSha,
        approvedPushUrls: approved.pushUrls,
        approvedOriginConfig: approved.originConfig,
      },
      {
        ...createGitHubService(),
        createPullRequest: async () => ({ url: "https://example.com/pull/1", number: 1 }),
      },
    );
    const featureAt = (path: string) =>
      git(root, "--git-dir", path, "for-each-ref", "--format=%(objectname)", "refs/heads/feature");
    expect(featureAt(remote)).toBe(approved.headSha);
    expect(featureAt(lookalike)).toBe("");
  } finally {
    vi.unstubAllEnvs();
    removeTempDirSync(root);
  }
});

it.skipIf(process.platform === "win32")(
  "preserves origin hooks when TMPDIR is symlinked",
  async () => {
    const root = createTempDirSync("paseo-pr-hook-symlink-", { cleanup: "manual" });
    try {
      const { repo, remote } = initializeRepo(root, "parent");
      const scratchTarget = join(root, "scratch");
      const scratchAlias = join(root, "scratch-alias");
      mkdirSync(scratchTarget);
      symlinkSync(scratchTarget, scratchAlias);
      vi.stubEnv("TMPDIR", scratchAlias);
      git(repo, "switch", "-c", "feature");
      git(repo, "commit", "--allow-empty", "-m", "Approved");
      const approved = await capturePrCheckoutState(repo, "main");
      git(repo, "commit", "--allow-empty", "-m", "Later local commit");
      writeFileSync(
        join(repo, ".git", "hooks", "pre-push"),
        '#!/bin/sh\nprintf "%s\\n%s\\n" "$1" "$2" > hook-args\n',
        { mode: 0o755 },
      );
      await createPullRequest(
        repo,
        {
          title: "Approved",
          head: approved.head,
          base: approved.base,
          approvedHeadSha: approved.headSha,
          approvedPushUrls: approved.pushUrls,
          approvedOriginConfig: approved.originConfig,
        },
        {
          ...createGitHubService(),
          createPullRequest: async () => ({ url: "https://example.com/pull/1", number: 1 }),
        },
      );
      expect(readFileSync(join(repo, "hook-args"), "utf8")).toBe(`origin\n${remote}\n`);
      expect(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature")).toBe(
        approved.headSha,
      );
    } finally {
      vi.unstubAllEnvs();
      removeTempDirSync(root);
    }
  },
);

it("snapshots the same exact default ref as the preview diff, even when local main tracks origin", async () => {
  const root = createTempDirSync("paseo-pr-comparison-base-", { cleanup: "manual" });
  try {
    const { repo } = initializeRepo(root, "parent");
    const upstream = join(root, "upstream.git");
    git(root, "init", "--bare", upstream);
    git(repo, "remote", "add", "upstream", upstream);
    git(repo, "push", "upstream", "main");
    git(repo, "fetch", "upstream", "main");
    git(repo, "symbolic-ref", "refs/remotes/upstream/HEAD", "refs/remotes/upstream/main");
    const originMain = git(repo, "rev-parse", "origin/main");
    git(repo, "commit", "--allow-empty", "-m", "Initial upstream divergence");
    git(repo, "push", "upstream", "main");
    git(repo, "switch", "-c", "feature");
    git(repo, "commit", "--allow-empty", "-m", "Feature");
    const approved = await capturePrCheckoutState(repo);
    expect(approved.base).toBe("main");
    const comparisonRef = await resolveCheckoutDiffBase(repo, {
      mode: "base",
      baseRef: approved.base,
    });
    expect(comparisonRef).toBe("refs/remotes/upstream/main");
    expect(approved.baseSha).toBe(git(repo, "rev-parse", "refs/remotes/upstream/main"));

    git(repo, "push", "upstream", "HEAD:refs/heads/main");
    const current = await capturePrCheckoutState(repo);
    expect(git(repo, "rev-parse", "origin/main")).toBe(originMain);
    expect(current).toEqual({ ...approved, baseSha: git(repo, "rev-parse", "upstream/main") });
    expect(current.baseSha).not.toBe(approved.baseSha);
  } finally {
    removeTempDirSync(root);
  }
});

it("rejects a push-only rewrite of an explicitly approved push URL without publishing", async () => {
  const root = createTempDirSync("paseo-pr-push-rewrite-", { cleanup: "manual" });
  try {
    const { repo, remote } = initializeRepo(root, "parent");
    const { remote: other } = initializeRepo(root, "other");
    git(repo, "switch", "-c", "feature");
    git(repo, "commit", "--allow-empty", "-m", "Approved");
    git(repo, "config", "remote.origin.pushurl", remote);
    git(repo, "config", `url.${other}.pushInsteadOf`, remote);
    const approved = await capturePrCheckoutState(repo, "main");
    expect(approved.pushUrls).toEqual([remote]);
    const create = vi.fn(async () => ({ url: "https://example.com/pull/1", number: 1 }));

    await expect(
      createPullRequest(
        repo,
        {
          title: "Approved",
          head: approved.head,
          base: approved.base,
          approvedHeadSha: approved.headSha,
          approvedPushUrls: approved.pushUrls,
          approvedOriginConfig: approved.originConfig,
        },
        { ...createGitHubService(), createPullRequest: create },
      ),
    ).rejects.toThrow("Approved push URL cannot be preserved");
    expect(create).not.toHaveBeenCalled();
    for (const destination of [remote, other]) {
      expect(git(root, "--git-dir", destination, "for-each-ref", "refs/heads/feature")).toBe("");
    }
  } finally {
    removeTempDirSync(root);
  }
});

it("lets an origin-scoped pre-push hook reject the approved SHA", async () => {
  const root = createTempDirSync("paseo-pr-pre-push-", { cleanup: "manual" });
  try {
    const { repo, remote } = initializeRepo(root, "parent");
    git(repo, "switch", "-c", "feature");
    git(repo, "commit", "--allow-empty", "-m", "Approved");
    const approved = await capturePrCheckoutState(repo, "main");
    git(repo, "commit", "--allow-empty", "-m", "Not approved");
    git(repo, "config", "core.hooksPath", "custom hooks");
    mkdirSync(join(repo, "custom hooks"));
    const hookInput = join(repo, "hook-stdin");
    writeFileSync(
      join(repo, "custom hooks", "pre-push"),
      [
        "#!/bin/sh",
        'test "$1" = origin || exit 0',
        'printf "%s\\n" "$2" > hook-stdin',
        "cat >> hook-stdin",
        'echo "origin policy rejected push" >&2',
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const create = vi.fn(async () => ({ url: "https://example.com/pull/1", number: 1 }));
    await expect(
      createPullRequest(
        repo,
        {
          title: "Approved",
          head: approved.head,
          base: approved.base,
          approvedHeadSha: approved.headSha,
          approvedPushUrls: approved.pushUrls,
          approvedOriginConfig: approved.originConfig,
        },
        { ...createGitHubService(), createPullRequest: create },
      ),
    ).rejects.toThrow("origin policy rejected push");
    expect(create).not.toHaveBeenCalled();
    const [hookDestination, hookUpdate] = readFileSync(hookInput, "utf8").split("\n");
    expect(hookDestination).toBe(remote);
    expect(hookUpdate?.split(" ").slice(0, 3)).toEqual([
      approved.headSha,
      approved.headSha,
      "refs/heads/feature",
    ]);
    expect(git(root, "--git-dir", remote, "for-each-ref", "refs/heads/feature")).toBe("");
    expect(git(repo, "config", "core.hooksPath")).toBe("custom hooks");
  } finally {
    removeTempDirSync(root);
  }
});

it.skipIf(process.platform === "win32")(
  "refuses to publish when Git cannot execute the forwarding hook",
  async () => {
    const root = createTempDirSync("paseo-pr-hook-execution-", { cleanup: "manual" });
    try {
      const { repo, remote } = initializeRepo(root, "parent");
      git(repo, "switch", "-c", "feature");
      git(repo, "commit", "--allow-empty", "-m", "Approved");
      writeFileSync(join(repo, ".git", "hooks", "pre-push"), "#!/bin/sh\nexit 1\n", {
        mode: 0o755,
      });
      const approved = await capturePrCheckoutState(repo, "main");
      // Simulate an executable-bit restriction without requiring a noexec mount.
      const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises");
      vi.mocked(writeFileAsync).mockImplementationOnce((path, data) =>
        actual.writeFile(path, data, { mode: 0o644 }),
      );
      const create = vi.fn(async () => ({ url: "https://example.com/pull/1", number: 1 }));
      await expect(
        createPullRequest(
          repo,
          {
            title: "Approved",
            head: approved.head,
            base: approved.base,
            approvedHeadSha: approved.headSha,
            approvedPushUrls: approved.pushUrls,
            approvedOriginConfig: approved.originConfig,
          },
          { ...createGitHubService(), createPullRequest: create },
        ),
      ).rejects.toThrow("Unable to execute the approved pre-push forwarding hook");
      expect(create).not.toHaveBeenCalled();
      expect(git(root, "--git-dir", remote, "for-each-ref", "refs/heads/feature")).toBe("");
    } finally {
      vi.mocked(writeFileAsync).mockReset();
      removeTempDirSync(root);
    }
  },
);

it("keeps HTTP push credentials out of failures and the Git trace", async () => {
  const root = createTempDirSync("paseo-pr-push-redaction-", { cleanup: "manual" });
  const server = createServer((_request, response) => response.writeHead(500).end());
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing local test server");
    const { repo } = initializeRepo(root, "parent");
    git(repo, "switch", "-c", "feature");
    git(repo, "commit", "--allow-empty", "-m", "Approved");
    const host = `127.0.0.1:${address.port}`;
    git(repo, "config", "remote.origin.pushurl", `http://test-user:sentinel-password@${host}/repo`);
    const approved = await capturePrCheckoutState(repo, "main");
    const tracePath = join(root, "git-trace.jsonl");
    vi.stubEnv("PASEO_GIT_TRACE_FILE", tracePath);
    const error = await createPullRequest(repo, {
      title: "Approved",
      head: approved.head,
      base: approved.base,
      approvedHeadSha: approved.headSha,
      approvedPushUrls: approved.pushUrls,
      approvedOriginConfig: approved.originConfig,
    }).then(
      () => {
        throw new Error("Expected push to fail");
      },
      (failure: unknown) => String(failure),
    );
    expect(error).toContain(`http://${host}/repo`);
    expect(error).not.toContain("test-user");
    expect(error).not.toContain("sentinel-password");
    await flushGitCommandTrace();
    const trace = readFileSync(tracePath, "utf8");
    expect(trace).toContain(`http://${host}/repo`);
    expect(trace).not.toContain("test-user");
    expect(trace).not.toContain("sentinel-password");
  } finally {
    await flushGitCommandTrace();
    vi.unstubAllEnvs();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    removeTempDirSync(root);
  }
});

it("records the pushed upstream when the branch already has multiple merge refs", async () => {
  const root = createTempDirSync("paseo-pr-multi-upstream-", { cleanup: "manual" });
  try {
    const { repo, remote } = initializeRepo(root, "parent");
    const { repo: legacy } = initializeRepo(root, "legacy");
    for (const checkout of [repo, legacy]) {
      git(checkout, "switch", "-c", "feature");
      git(checkout, "commit", "--allow-empty", "-m", "Feature");
      git(checkout, "config", "branch.feature.remote", "origin");
      git(checkout, "config", "--add", "branch.feature.merge", "refs/heads/main");
      git(checkout, "config", "--add", "branch.feature.merge", "refs/heads/another-base");
    }
    git(legacy, "push", "--set-upstream", "origin", "feature");
    const pushedRef = git(legacy, "config", "--get-all", "branch.feature.merge").split("\n").at(-1);
    expect(pushedRef).toBe("refs/heads/feature");

    const approved = await capturePrCheckoutState(repo, "main");
    const unchangedMain = git(repo, "rev-parse", "origin/main");
    git(repo, "commit", "--allow-empty", "-m", "Not approved");
    const currentHead = git(repo, "rev-parse", "HEAD");
    const create = vi.fn(async () => ({ url: "https://example.com/pull/1", number: 1 }));
    await createPullRequest(
      repo,
      {
        title: "Approved",
        head: approved.head,
        base: approved.base,
        approvedHeadSha: approved.headSha,
        approvedPushUrls: approved.pushUrls,
        approvedOriginConfig: approved.originConfig,
      },
      { ...createGitHubService(), createPullRequest: create },
    );
    expect(git(repo, "config", "--get-all", "branch.feature.merge")).toBe(pushedRef);
    expect(git(repo, "rev-parse", "--abbrev-ref", "@{upstream}")).toBe("origin/feature");
    expect(git(repo, "rev-parse", "origin/feature")).toBe(approved.headSha);
    expect(git(repo, "rev-parse", "origin/main")).toBe(unchangedMain);
    expect(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature")).toBe(
      approved.headSha,
    );
    expect(git(repo, "rev-parse", "HEAD")).toBe(currentHead);
    expect(create).toHaveBeenCalledOnce();
  } finally {
    removeTempDirSync(root);
  }
});

it.each(["local", "symbolic"])(
  "does not rewind a local branch through a %s upstream mapping",
  async (mapping) => {
    const root = createTempDirSync("paseo-pr-upstream-", { cleanup: "manual" });
    try {
      const { repo, remote } = initializeRepo(root, "parent");
      git(repo, "switch", "-c", "feature");
      git(repo, "commit", "--allow-empty", "-m", "Approved");
      if (mapping === "local") {
        git(repo, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
      } else {
        git(repo, "symbolic-ref", "refs/remotes/origin/feature", "refs/heads/feature");
      }
      const approved = await capturePrCheckoutState(repo, "main");
      git(repo, "commit", "--allow-empty", "-m", "Newer local commit");
      const localTip = git(repo, "rev-parse", "HEAD");
      await createPullRequest(
        repo,
        {
          title: "Approved",
          head: approved.head,
          base: approved.base,
          approvedHeadSha: approved.headSha,
          approvedPushUrls: approved.pushUrls,
          approvedOriginConfig: approved.originConfig,
        },
        {
          ...createGitHubService(),
          createPullRequest: async () => ({ url: "https://example.com/pull/1", number: 1 }),
        },
      );
      expect(git(repo, "rev-parse", "HEAD")).toBe(localTip);
      expect(git(repo, "rev-parse", "refs/heads/feature")).toBe(localTip);
      expect(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature")).toBe(
        approved.headSha,
      );
      if (mapping === "symbolic")
        expect(git(repo, "symbolic-ref", "refs/remotes/origin/feature")).toBe("refs/heads/feature");
    } finally {
      removeTempDirSync(root);
    }
  },
);

it.each(["tracked", "untracked", "detached", "other-branch", "renamed-remote", "rewritten-proxy"])(
  "pushes unpublished %s submodule branches on demand while pinning the parent",
  async (tracking) => {
    const root = createTempDirSync("paseo-pr-submodules-[literal] ", { cleanup: "manual" });
    try {
      const { repo, remote } = initializeRepo(root, "parent");
      const sub = initializeRepo(
        root,
        tracking === "rewritten-proxy" ? "parent.git-core" : "dependency",
      );
      git(sub.repo, "symbolic-ref", "HEAD", "refs/heads/main");
      git(root, "--git-dir", sub.remote, "symbolic-ref", "HEAD", "refs/heads/main");
      git(repo, "-c", "protocol.file.allow=always", "submodule", "add", sub.remote, "dependency");
      git(repo, "add", ".");
      git(repo, "commit", "-m", "Add dependency");
      git(repo, "switch", "-c", "feature");
      const checkout = join(repo, "dependency");
      git(checkout, "config", "user.name", "Test");
      git(checkout, "config", "user.email", "test@example.com");
      git(checkout, "config", "protocol.file.allow", "always");
      git(checkout, "config", "push.default", "simple");
      git(checkout, "switch", "-c", "feature");
      if (tracking === "tracked") {
        git(checkout, "config", "branch.feature.remote", "origin");
        git(checkout, "config", "branch.feature.merge", "refs/heads/feature");
      }
      const childUpstream = git(
        checkout,
        "for-each-ref",
        "--format=%(upstream)",
        "refs/heads/feature",
      );
      expect(childUpstream).toBe(tracking === "tracked" ? "refs/remotes/origin/feature" : "");
      writeFileSync(join(checkout, "change.txt"), "dependency change\n");
      git(checkout, "add", ".");
      git(checkout, "commit", "-m", "Unpublished dependency change");
      const dependencySha = git(checkout, "rev-parse", "HEAD");
      if (tracking === "detached") {
        git(checkout, "switch", "--detach", dependencySha);
      }
      git(repo, "add", "dependency");
      git(repo, "commit", "-m", "Use dependency change");
      if (tracking === "other-branch") {
        git(checkout, "switch", "-c", "private-wip");
        git(checkout, "commit", "--allow-empty", "-m", "Unrelated child work");
        // The default push must not pick up these unrelated configured refs.
        git(checkout, "config", "remote.origin.push", "refs/heads/private-wip");
      }
      const childHead = git(checkout, "rev-parse", "--abbrev-ref", "HEAD");
      const childHeadSha = git(checkout, "rev-parse", "HEAD");
      let childDestination = sub.remote;
      const tracePath = join(root, "git-trace.jsonl");
      if (tracking === "rewritten-proxy") {
        childDestination = join(root, "mirror", "parent.git-core.git");
        git(root, "init", "--bare", childDestination);
        git(repo, "config", "remote.origin.pushurl", remote);
        const globalConfig = join(root, "global.gitconfig");
        git(
          repo,
          "config",
          "--file",
          globalConfig,
          `url.${root}/mirror/.pushInsteadOf`,
          `${root}/`,
        );
        vi.stubEnv("GIT_CONFIG_GLOBAL", globalConfig);
        vi.stubEnv("PASEO_GIT_TRACE_FILE", tracePath);
        git(
          checkout,
          "config",
          "remote.origin.proxy",
          "socks5h://proxy-user:proxy-sentinel@localhost:1080",
        );
        expect(git(checkout, "remote", "get-url", "--push", "origin")).toBe(childDestination);
      }
      const selectedRemote = tracking === "renamed-remote" ? "publish" : "origin";
      if (selectedRemote !== "origin") git(checkout, "remote", "rename", "origin", selectedRemote);
      git(checkout, "config", "core.hooksPath", "child hooks");
      mkdirSync(join(checkout, "child hooks"));
      const childHookOutput = join(checkout, "pre-push-input");
      writeFileSync(
        join(checkout, "child hooks", "pre-push"),
        '#!/bin/sh\nprintf "%s\\n" "$1" "$2" > pre-push-input\ncat >> pre-push-input\n',
        { mode: 0o755 },
      );
      const childRemotes = git(checkout, "config", "--get-regexp", "^remote\\.");
      git(repo, "config", "push.recurseSubmodules", "on-demand");
      const approved = await capturePrCheckoutState(repo, "main");
      git(repo, "commit", "--allow-empty", "-m", "Not approved");
      let creations = 0;
      await createPullRequest(
        repo,
        {
          title: "Approved dependency change",
          head: approved.head,
          base: approved.base,
          approvedHeadSha: approved.headSha,
          approvedPushUrls: approved.pushUrls,
          approvedOriginConfig: approved.originConfig,
        },
        {
          ...createGitHubService(),
          createPullRequest: async () => {
            creations++;
            return { url: "https://example.com/pull/1", number: 1 };
          },
        },
      );
      expect(git(root, "--git-dir", remote, "rev-parse", "refs/heads/feature")).toBe(
        approved.headSha,
      );
      expect(git(root, "--git-dir", childDestination, "rev-parse", "refs/heads/feature")).toBe(
        dependencySha,
      );
      expect(git(repo, "rev-parse", "HEAD")).not.toBe(approved.headSha);
      expect(creations).toBe(1);
      expect(git(checkout, "rev-parse", "--abbrev-ref", "HEAD")).toBe(childHead);
      expect(git(checkout, "rev-parse", "HEAD")).toBe(childHeadSha);
      const [hookRemote, hookDestination, hookUpdate] = readFileSync(childHookOutput, "utf8").split(
        "\n",
      );
      expect([hookRemote, hookDestination]).toEqual([selectedRemote, childDestination]);
      expect(hookUpdate?.split(" ").slice(0, 3)).toEqual([
        "refs/heads/feature",
        dependencySha,
        "refs/heads/feature",
      ]);
      expect(
        git(root, "--git-dir", sub.remote, "for-each-ref", "--format=%(refname)", "refs/heads"),
      ).toBe(
        tracking === "rewritten-proxy" ? "refs/heads/main" : "refs/heads/feature\nrefs/heads/main",
      );
      if (tracking === "rewritten-proxy") {
        await flushGitCommandTrace();
        const trace = readFileSync(tracePath, "utf8");
        expect(trace.includes("proxy-sentinel") || trace.includes("proxy-user")).toBe(false);
      }
      expect(git(checkout, "config", "--get-regexp", "^remote\\.")).toBe(childRemotes);
      expect(git(checkout, "for-each-ref", "--format=%(upstream)", "refs/heads/feature")).toBe(
        childUpstream,
      );
    } finally {
      await flushGitCommandTrace();
      vi.unstubAllEnvs();
      removeTempDirSync(root);
    }
  },
);

it("rejects PR preparation while an interactive rebase is paused at an edit", async () => {
  const root = createTempDirSync("paseo-pr-rebase-", { cleanup: "manual" });
  try {
    const { repo } = initializeRepo(root, "parent");
    git(repo, "switch", "-c", "feature");
    writeFileSync(join(repo, "one.txt"), "one\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "First change");
    writeFileSync(join(repo, "two.txt"), "two\n");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "Second change");
    git(repo, "-c", "sequence.editor=sed -i '1s/^pick /edit /'", "rebase", "-i", "main");
    expect(await getCurrentBranch(repo)).toBe("feature");
    expect(git(repo, "rev-parse", "HEAD")).not.toBe(git(repo, "rev-parse", "feature"));
    await expect(capturePrCheckoutState(repo, "main")).rejects.toThrow(
      "Finish the rebase or attach a branch before preparing a PR",
    );
  } finally {
    removeTempDirSync(root);
  }
});
