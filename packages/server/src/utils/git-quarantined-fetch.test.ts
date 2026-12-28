import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { Socket } from "node:net";
import { chmod, cp, mkdir, readdir, readFile, unlink, utimes, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { createGunzip } from "node:zlib";
import { afterAll, afterEach, describe, expect, test } from "vitest";
import { batchUpdateRefs } from "../test-utils/git-fixture.js";
import { createTempDir, removeTempDir } from "../test-utils/temp-dir.js";
import { runQuarantinedGitFetch } from "./git-quarantined-fetch.js";
import { runWithRepositoryRoot } from "./git-repository-discovery.js";
import { isGitVersionAtLeast, readGitVersion } from "./git-version.js";
import { runGitCommand, type RunGitCommand } from "./run-git-command.js";

const posixOnly = test.skipIf(process.platform === "win32");
// Git 2.41 added `fetch --porcelain`. Older Git updates refs with a second, native fetch, so the
// single transfer, our reflog message and our ref compare-and-swap exist only on newer Git.
const porcelainOnly = test.runIf(isGitVersionAtLeast(await readGitVersion(), [2, 41]));

const roots: string[] = [];
const servers: Server[] = [];
const sockets = new Set<Socket>();

afterEach(async () => {
  for (const socket of sockets) socket.destroy();
  sockets.clear();
  for (const server of servers.splice(0)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  for (const root of roots.splice(0)) {
    await removeTempDir(root);
  }
});

interface Fixture {
  root: string;
  /** Bare repository standing in for the remote. */
  remote: string;
  /** Working clone used to publish new history to the remote. */
  work: string;
  /** Repository under test: a clone of `remote` whose refs the fetch maintains. */
  clone: string;
  env: Record<string, string>;
  git(cwd: string, args: string[], env?: Record<string, string>): Promise<string>;
  /** The `run` handed to `runQuarantinedGitFetch`: real Git with hermetic configuration. */
  run: RunGitCommand;
  commit(cwd: string, file: string, contents: string | Buffer): Promise<string>;
  pushWork(...refspecs: string[]): Promise<void>;
  objects(): string;
}

let defaultTemplateRoot: string | null = null;
let defaultTemplatePromise: Promise<string> | null = null;

afterAll(async () => {
  if (defaultTemplateRoot) {
    await removeTempDir(defaultTemplateRoot);
    defaultTemplateRoot = null;
    defaultTemplatePromise = null;
  }
});

async function getDefaultFixtureTemplate(gitconfigContent: string): Promise<string> {
  if (!defaultTemplatePromise) {
    defaultTemplatePromise = (async () => {
      const templateRoot = await createTempDir("paseo-qfetch-template-", { cleanup: "manual" });
      defaultTemplateRoot = templateRoot;
      const gitconfig = join(templateRoot, "gitconfig");
      await writeFile(gitconfig, gitconfigContent);
      const env: Record<string, string> = {
        GIT_CONFIG_GLOBAL: gitconfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        NO_PROXY: "127.0.0.1",
        no_proxy: "127.0.0.1",
      };
      const git = async (cwd: string, args: string[]) =>
        (await runGitCommand(args, { cwd, env })).stdout.trim();
      const remote = join(templateRoot, "remote.git");
      const work = join(templateRoot, "work");
      const clone = join(templateRoot, "clone");
      await git(templateRoot, ["init", "--bare", remote]);
      await git(templateRoot, ["init", work]);
      await git(work, ["remote", "add", "origin", remote]);
      await writeFile(join(work, "a.txt"), "one\n");
      await git(work, ["add", "--", "a.txt"]);
      await git(work, ["commit", "-m", "edit a.txt"]);
      await git(work, ["push", "--force", "origin", "main"]);
      await git(templateRoot, ["clone", remote, clone]);
      return templateRoot;
    })();
  }
  return defaultTemplatePromise;
}

async function createFixture(
  options: { objectFormat?: "sha256"; refFormat?: "reftable"; cloneArgs?: string[] } = {},
): Promise<Fixture> {
  const root = await createTempDir("paseo-qfetch-", { cleanup: "manual" });
  roots.push(root);
  const gitconfigContent = [
    "[user]\n\tname = Fixture\n\temail = fixture@example.invalid",
    "[init]\n\tdefaultBranch = main",
    '[protocol "file"]\n\tallow = always',
    "[uploadpack]\n\tallowFilter = true\n\tallowAnySHA1InWant = true",
    "[fetch]\n\tunpackLimit = 1",
    "[gc]\n\tauto = 0",
    "",
  ].join("\n");
  const gitconfig = join(root, "gitconfig");
  const env: Record<string, string> = {
    GIT_CONFIG_GLOBAL: gitconfig,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    NO_PROXY: "127.0.0.1",
    no_proxy: "127.0.0.1",
  };
  const git = async (cwd: string, args: string[], extraEnv: Record<string, string> = {}) =>
    (await runGitCommand(args, { cwd, env: { ...env, ...extraEnv } })).stdout.trim();
  const run: RunGitCommand = (args, runOptions) =>
    runGitCommand(args, { ...runOptions, env: { ...runOptions.env, ...env } });

  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const clone = join(root, "clone");
  const commit = async (cwd: string, file: string, contents: string | Buffer) => {
    await mkdir(join(cwd, file, ".."), { recursive: true });
    await writeFile(join(cwd, file), contents);
    await git(cwd, ["add", "--", file]);
    await git(cwd, ["commit", "-m", `edit ${file}`]);
    return git(cwd, ["rev-parse", "HEAD"]);
  };
  const pushWork = async (...refspecs: string[]) => {
    await git(work, ["push", "--force", "origin", ...refspecs]);
  };

  if (!options.objectFormat && !options.refFormat && !options.cloneArgs) {
    // Reuse a cached template repo on disk to avoid 8 git process spawns per default test.
    const templateRoot = await getDefaultFixtureTemplate(gitconfigContent);
    await cp(templateRoot, root, { recursive: true });
    const remotePosix = remote.replaceAll("\\", "/");
    for (const repoDir of [work, clone]) {
      const cfgPath = join(repoDir, ".git", "config");
      const raw = await readFile(cfgPath, "utf8");
      const updated = raw.replace(/^(\s*url\s*=\s*).*$/m, `$1${remotePosix}`);
      if (updated === raw) {
        throw new Error(`Expected origin url entry in ${cfgPath}`);
      }
      await writeFile(cfgPath, updated, "utf8");
    }
  } else {
    await writeFile(gitconfig, gitconfigContent);
    const format = [
      ...(options.objectFormat ? [`--object-format=${options.objectFormat}`] : []),
      ...(options.refFormat ? [`--ref-format=${options.refFormat}`] : []),
    ];
    await git(root, ["init", "--bare", ...format, remote]);
    await git(root, ["init", ...format, work]);
    await git(work, ["remote", "add", "origin", remote]);
    await commit(work, "a.txt", "one\n");
    await pushWork("main");
    await git(root, ["clone", ...(options.cloneArgs ?? []), remote, clone]);
  }
  return {
    root,
    remote,
    work,
    clone,
    env,
    git,
    run,
    commit,
    pushWork,
    objects: () => join(clone, ".git", "objects"),
  };
}

function fetchOptions(
  fx: Fixture,
  overrides: Partial<Parameters<typeof runQuarantinedGitFetch>[0]> = {},
) {
  return {
    cwd: fx.clone,
    remote: "origin",
    prune: true,
    timeout: 30_000,
    run: fx.run,
    ...overrides,
  };
}

async function remoteTrackingRefs(fx: Fixture, cwd = fx.clone): Promise<Record<string, string>> {
  const out = await fx.git(cwd, [
    "for-each-ref",
    "--format=%(refname) %(objectname)",
    "refs/remotes",
    "refs/tags",
  ]);
  return Object.fromEntries(
    out
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ") as [string, string]),
  );
}

async function expectNoQuarantineResidue(objectsDir: string): Promise<void> {
  const top = await readdir(objectsDir);
  expect(top.filter((name) => name.startsWith("tmp_"))).toEqual([]);
  const packDir = join(objectsDir, "pack");
  const packs = existsSync(packDir) ? await readdir(packDir) : [];
  expect(packs.filter((name) => name.startsWith("tmp_"))).toEqual([]);
}

async function expectIntact(fx: Fixture, cwd = fx.clone): Promise<void> {
  await fx.git(cwd, ["fsck", "--no-dangling"]);
}

/** A script that serves the real `git upload-pack` for 512 KiB, then stalls or hangs up. */
async function writeCutUploadPack(fx: Fixture, mode: "stall" | "drop"): Promise<string> {
  // Node forwards each chunk as it arrives. `head -c` buffers on some systems, which holds back
  // the ref advertisement and deadlocks the transfer before it starts.
  const cutter = join(fx.root, "cut.cjs");
  await writeFile(
    cutter,
    `let sent = 0;
process.stdin.on("data", (chunk) => {
  const part = chunk.subarray(0, 524288 - sent);
  sent += part.length;
  process.stdout.write(part, () => {
    if (sent === 524288) process.exit(0);
  });
});
`,
  );
  const script = join(fx.root, `upload-pack-${mode}.sh`);
  await writeFile(
    script,
    `#!/bin/sh\ngit upload-pack "$@" | "${process.execPath}" "${cutter}"\n${mode === "stall" ? "sleep 30\n" : ""}`,
  );
  await chmod(script, 0o755);
  return script;
}

/** Makes the remote send commits without their trees, so a fetched tip is not connected. */
async function omitTreesFromRemotePacks(fx: Fixture): Promise<Record<string, string>> {
  const hook = join(fx.root, "pack-objects-hook.sh");
  await writeFile(hook, '#!/bin/sh\nshift 2\nexec git pack-objects --filter=tree:0 "$@"\n');
  await chmod(hook, 0o755);
  const hookedConfig = join(fx.root, "hooked-gitconfig");
  await writeFile(
    hookedConfig,
    `${await readFile(fx.env.GIT_CONFIG_GLOBAL!, "utf8")}[uploadpack]\n\tpackObjectsHook = ${hook}\n`,
  );
  return { GIT_CONFIG_GLOBAL: hookedConfig };
}

async function publishLargeBranch(fx: Fixture): Promise<void> {
  await fx.commit(fx.work, "big.bin", randomBytes(1_500_000));
  await fx.pushWork("main");
}

describe("runQuarantinedGitFetch: ordinary updates", () => {
  test("publishes fast-forwards, force-pushes, new and pruned branches, and tags", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "feat"]);
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("feat", "gone");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.git(fx.work, ["reset", "--hard", "HEAD~1"]);
    await fx.commit(fx.work, "c.txt", "diverged\n");
    await fx.git(fx.work, ["tag", "-a", "v1", "-m", "v1"]);
    await fx.git(fx.work, ["branch", "fresh"]);
    await fx.pushWork("main", "fresh", "v1");
    await fx.git(fx.work, ["push", "origin", "--delete", "gone"]);

    await runQuarantinedGitFetch(fetchOptions(fx));

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    expect(refs["refs/remotes/origin/fresh"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "fresh"]),
    );
    expect(refs["refs/remotes/origin/gone"]).toBeUndefined();
    expect(refs["refs/tags/v1"]).toBeDefined();
    await expectIntact(fx);
    await expectNoQuarantineResidue(fx.objects());
    // Objects arrived in the repository's own object store.
    await fx.git(fx.clone, ["cat-file", "-e", refs["refs/tags/v1"]!]);
  });

  porcelainOnly("writes reflog entries where the repository records them", async () => {
    const fx = await createFixture();
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");

    await runQuarantinedGitFetch(fetchOptions(fx, { reflogMessage: "fetch origin: paseo test" }));

    const log = await fx.git(fx.clone, ["reflog", "show", "refs/remotes/origin/main"]);
    expect(log).toContain("fetch origin: paseo test");
  });

  test("prunes without downloading when the remote only deleted a branch", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("gone");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.git(fx.work, ["push", "origin", "--delete", "gone"]);

    await runQuarantinedGitFetch(fetchOptions(fx));

    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/gone"]).toBeUndefined();
    await expectNoQuarantineResidue(fx.objects());
  });

  test("changes nothing when the remote has not moved", async () => {
    const fx = await createFixture();
    const before = await remoteTrackingRefs(fx);
    await runQuarantinedGitFetch(fetchOptions(fx));
    expect(await remoteTrackingRefs(fx)).toEqual(before);
    await expectNoQuarantineResidue(fx.objects());
  });

  test("replaces a branch with a same-named directory of branches in one cycle", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "foo"]);
    await fx.pushWork("foo");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.git(fx.work, ["push", "origin", "--delete", "foo"]);
    await fx.git(fx.work, ["branch", "-D", "foo"]);
    await fx.git(fx.work, ["branch", "foo/bar"]);
    await fx.pushWork("foo/bar");

    await runQuarantinedGitFetch(fetchOptions(fx));

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/foo"]).toBeUndefined();
    expect(refs["refs/remotes/origin/foo/bar"]).toBeDefined();
    await expectIntact(fx);
  });

  test("handles branch names with a no-break space", async () => {
    const fx = await createFixture();
    const name = "topic\u00a0one";
    await fx.git(fx.work, ["branch", name]);
    await fx.commit(fx.work, "main2.txt", "main2\n");
    await fx.pushWork("main", name);

    await runQuarantinedGitFetch(fetchOptions(fx));

    const refs = await remoteTrackingRefs(fx);
    expect(refs[`refs/remotes/origin/${name}`]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", name]),
    );
    expect(refs["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
  });

  test("ignores the FETCH_HEAD row for an upstream the refspec does not map", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "topic"]);
    await fx.pushWork("main", "topic");
    await fx.git(fx.clone, [
      "config",
      "remote.origin.fetch",
      "+refs/heads/topic:refs/remotes/origin/topic",
    ]);
    await fx.git(fx.clone, ["config", "branch.main.remote", "origin"]);
    await fx.git(fx.clone, ["config", "branch.main.merge", "refs/heads/main"]);
    await fx.git(fx.work, ["checkout", "-q", "topic"]);
    await fx.commit(fx.work, "topic2.txt", "topic2\n");
    await fx.pushWork("main", "topic");

    await runQuarantinedGitFetch(fetchOptions(fx));

    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/topic"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "topic"]),
    );
  });

  test("handles Unicode branch names", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "feature/日本語-ü"]);
    await fx.pushWork("feature/日本語-ü");

    await runQuarantinedGitFetch(fetchOptions(fx));

    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/feature/日本語-ü"]).toBeDefined();
  });

  test("fetches only the requested refspecs", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "other"]);
    await fx.pushWork("other");

    await runQuarantinedGitFetch(
      fetchOptions(fx, { prune: false, refspecs: ["+refs/heads/other:refs/remotes/origin/other"] }),
    );

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/other"]).toBeDefined();
  });

  test("leaves unrelated temporary files in the object store alone", async () => {
    const fx = await createFixture();
    await mkdir(join(fx.objects(), "pack"), { recursive: true });
    await writeFile(join(fx.objects(), "pack", "tmp_pack_userRun"), "user git in progress");
    await mkdir(join(fx.objects(), "tmp_objdir-incoming-abc123"));
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");

    await runQuarantinedGitFetch(fetchOptions(fx));

    expect(existsSync(join(fx.objects(), "pack", "tmp_pack_userRun"))).toBe(true);
    expect(existsSync(join(fx.objects(), "tmp_objdir-incoming-abc123"))).toBe(true);
  });

  porcelainOnly("does not fetch a second time when the remote advances mid-fetch", async () => {
    const fx = await createFixture();
    const fetches: string[][] = [];
    let advanced = false;
    const run: RunGitCommand = async (args, options) => {
      const result = await fx.run(args, options);
      if (args.includes("fetch")) {
        fetches.push(args);
        if (!advanced) {
          advanced = true;
          await fx.commit(fx.work, "late.txt", "late\n");
          await fx.pushWork("main");
        }
      }
      return result;
    };
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");
    const stagedTip = await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]);

    await runQuarantinedGitFetch(fetchOptions(fx, { run }));

    expect(fetches).toHaveLength(1);
    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/main"]).toBe(stagedTip);
    await expectIntact(fx);
    await expectNoQuarantineResidue(fx.objects());
  });
});

describe("runQuarantinedGitFetch: aborted transfers", () => {
  posixOnly(
    "a timed-out fetch leaves nothing behind, even after the helpers are gone",
    async () => {
      const fx = await createFixture();
      await publishLargeBranch(fx);
      await fx.git(fx.clone, [
        "config",
        "remote.origin.uploadpack",
        await writeCutUploadPack(fx, "stall"),
      ]);
      const before = await remoteTrackingRefs(fx);

      for (let attempt = 0; attempt < 3; attempt++) {
        await expect(runQuarantinedGitFetch(fetchOptions(fx, { timeout: 1_500 }))).rejects.toThrow(
          "timed out",
        );
        await expectNoQuarantineResidue(fx.objects());
      }
      await new Promise((resolve) => setTimeout(resolve, 500));

      await expectNoQuarantineResidue(fx.objects());
      expect(await remoteTrackingRefs(fx)).toEqual(before);
      await expectIntact(fx);
    },
    30_000,
  );

  posixOnly("a connection dropped mid-pack leaves nothing behind", async () => {
    const fx = await createFixture();
    await publishLargeBranch(fx);
    await fx.git(fx.clone, [
      "config",
      "remote.origin.uploadpack",
      await writeCutUploadPack(fx, "drop"),
    ]);
    const before = await remoteTrackingRefs(fx);

    await expect(runQuarantinedGitFetch(fetchOptions(fx))).rejects.toThrow(
      /EOF|disconnect|index-pack/i,
    );

    await expectNoQuarantineResidue(fx.objects());
    expect(await remoteTrackingRefs(fx)).toEqual(before);
  });

  posixOnly(
    "an HTTP transfer that stalls mid-pack leaves nothing behind",
    async () => {
      const fx = await createFixture();
      await publishLargeBranch(fx);
      const url = await serveStallingHttpRemote(fx.remote, 524_288);
      await fx.git(fx.clone, ["remote", "set-url", "origin", url]);
      const before = await remoteTrackingRefs(fx);

      await expect(runQuarantinedGitFetch(fetchOptions(fx, { timeout: 2_000 }))).rejects.toThrow(
        "timed out",
      );
      await expectNoQuarantineResidue(fx.objects());
      await new Promise((resolve) => setTimeout(resolve, 500));

      await expectNoQuarantineResidue(fx.objects());
      expect(await remoteTrackingRefs(fx)).toEqual(before);
    },
    30_000,
  );

  test("a failed object promotion publishes no refs and cleans up", async () => {
    const fx = await createFixture();
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");
    // Small fetches arrive as loose objects, which the blockers below target.
    await fx.git(fx.clone, ["config", "fetch.unpackLimit", "1000"]);
    const before = await remoteTrackingRefs(fx);
    const objects = fx.objects();
    const run: RunGitCommand = async (args, options) => {
      const result = await fx.run(args, options);
      if (args.includes("fetch")) {
        // Block every loose-object fan-out directory the promotion will need.
        for (const hex of Array.from({ length: 256 }, (_, i) => i.toString(16).padStart(2, "0"))) {
          const target = join(objects, hex);
          if (!existsSync(target)) await writeFile(target, "not a directory");
        }
      }
      return result;
    };

    await expect(runQuarantinedGitFetch(fetchOptions(fx, { run }))).rejects.toThrow();

    expect(await remoteTrackingRefs(fx)).toEqual(before);
    const leftover = (await readdir(objects)).filter((name) => name.startsWith("tmp_"));
    expect(leftover).toEqual([]);
  });

  posixOnly("a client-side connectivity failure prunes and promotes nothing", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("gone");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.git(fx.work, ["push", "origin", "--delete", "gone"]);
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");
    const envOverlay = await omitTreesFromRemotePacks(fx);
    const before = await remoteTrackingRefs(fx);

    await expect(runQuarantinedGitFetch(fetchOptions(fx, { envOverlay }))).rejects.toThrow();

    expect(await remoteTrackingRefs(fx)).toEqual(before);
    await expectNoQuarantineResidue(fx.objects());
  });
});

describe("runQuarantinedGitFetch: partial ref rejection", () => {
  test("publishes the accepted updates and still reports the rejected ref", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["checkout", "-q", "-b", "feat"]);
    await fx.commit(fx.work, "f1.txt", "f1\n");
    await fx.git(fx.work, ["checkout", "-q", "main"]);
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("feat", "gone");
    await fx.git(fx.clone, ["config", "remote.origin.fetch", "refs/heads/*:refs/remotes/origin/*"]);
    await runQuarantinedGitFetch(fetchOptions(fx));
    const featBefore = (await remoteTrackingRefs(fx))["refs/remotes/origin/feat"];
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.git(fx.work, ["checkout", "-q", "feat"]);
    await fx.git(fx.work, ["reset", "--hard", "HEAD~1"]);
    await fx.commit(fx.work, "rewritten.txt", "rewritten\n");
    await fx.git(fx.work, ["checkout", "-q", "main"]);
    await fx.pushWork("main", "feat");
    await fx.git(fx.work, ["push", "origin", "--delete", "gone"]);

    await expect(runQuarantinedGitFetch(fetchOptions(fx))).rejects.toThrow(
      // Porcelain names the full ref; older Git prints the short one.
      /origin\/feat/,
    );

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    expect(refs["refs/remotes/origin/gone"]).toBeUndefined();
    expect(refs["refs/remotes/origin/feat"]).toBe(featBefore);
    await expectIntact(fx);
    await expectNoQuarantineResidue(fx.objects());
  });

  test("a clobbered tag is reported while the branch update lands", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["tag", "v1"]);
    await fx.pushWork("v1");
    await fx.git(fx.clone, ["config", "remote.origin.tagOpt", "--tags"]);
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.git(fx.work, ["tag", "-f", "v1"]);
    await fx.pushWork("main", "+refs/tags/v1");
    const v1Before = (await remoteTrackingRefs(fx))["refs/tags/v1"];

    await expect(runQuarantinedGitFetch(fetchOptions(fx))).rejects.toThrow(/\bv1\b/);

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    expect(refs["refs/tags/v1"]).toBe(v1Before);
    await expectIntact(fx);
    await expectNoQuarantineResidue(fx.objects());
  });
});

describe("runQuarantinedGitFetch: concurrency with other Git users", () => {
  porcelainOnly(
    "does not overwrite a ref a user updated meanwhile, and still publishes the rest",
    async () => {
      const fx = await createFixture();
      await fx.git(fx.work, ["branch", "a"]);
      await fx.git(fx.work, ["branch", "b"]);
      await fx.pushWork("a", "b");
      await runQuarantinedGitFetch(fetchOptions(fx));
      await fx.git(fx.work, ["checkout", "-q", "a"]);
      await fx.commit(fx.work, "a2.txt", "a2\n");
      await fx.git(fx.work, ["checkout", "-q", "b"]);
      await fx.commit(fx.work, "b2.txt", "b2\n");
      await fx.pushWork("a", "b");
      const tree = await fx.git(fx.clone, ["rev-parse", "refs/remotes/origin/a^{tree}"]);
      const parent = await fx.git(fx.clone, ["rev-parse", "refs/remotes/origin/a"]);
      const userOid = await fx.git(fx.clone, ["commit-tree", tree, "-p", parent, "-m", "user"]);
      let raced = false;
      const run: RunGitCommand = async (args, options) => {
        if (args[0] === "update-ref" && !raced) {
          raced = true;
          await fx.git(fx.clone, ["update-ref", "refs/remotes/origin/a", userOid]);
        }
        return fx.run(args, options);
      };

      await runQuarantinedGitFetch(fetchOptions(fx, { run }));

      const refs = await remoteTrackingRefs(fx);
      expect(refs["refs/remotes/origin/a"]).toBe(userOid);
      expect(refs["refs/remotes/origin/b"]).toBe(
        await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "b"]),
      );
      await expectIntact(fx);
    },
  );

  test("a locked prune fails the fetch but does not hold back updates", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("main", "gone");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.git(fx.root, ["--git-dir", fx.remote, "branch", "-D", "gone"]);
    await fx.git(fx.work, ["checkout", "-q", "main"]);
    await fx.commit(fx.work, "main2.txt", "main2\n");
    await fx.pushWork("main");
    const lock = join(fx.clone, ".git", "refs", "remotes", "origin", "gone.lock");
    await writeFile(lock, "");

    await expect(runQuarantinedGitFetch(fetchOptions(fx))).rejects.toThrow();

    const during = await remoteTrackingRefs(fx);
    expect(during["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    expect(during).toHaveProperty(["refs/remotes/origin/gone"]);
    await unlink(lock);
    await runQuarantinedGitFetch(fetchOptions(fx));
    expect(await remoteTrackingRefs(fx)).not.toHaveProperty(["refs/remotes/origin/gone"]);
  });

  test("a locked ref fails the fetch but does not hold back unrelated refs", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "other"]);
    await fx.pushWork("main", "other");
    await runQuarantinedGitFetch(fetchOptions(fx));
    const before = await remoteTrackingRefs(fx);
    await fx.commit(fx.work, "main2.txt", "main2\n");
    await fx.git(fx.work, ["checkout", "-q", "other"]);
    await fx.commit(fx.work, "other2.txt", "other2\n");
    await fx.pushWork("main", "other");
    const lock = join(fx.clone, ".git", "refs", "remotes", "origin", "main.lock");
    await writeFile(lock, "");

    await expect(runQuarantinedGitFetch(fetchOptions(fx))).rejects.toThrow();

    const during = await remoteTrackingRefs(fx);
    expect(during["refs/remotes/origin/main"]).toBe(before["refs/remotes/origin/main"]);
    expect(during["refs/remotes/origin/other"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "other"]),
    );
    await unlink(lock);
    await runQuarantinedGitFetch(fetchOptions(fx));
    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    await expectIntact(fx);
  });

  posixOnly(
    "a concurrent fetch never sweeps a stage that is still in use",
    async () => {
      const fx = await createFixture();
      await publishLargeBranch(fx);
      const url = await serveStallingHttpRemote(fx.remote, 524_288);
      await fx.git(fx.clone, ["remote", "add", "slow", url]);
      const stalled = runQuarantinedGitFetch(fetchOptions(fx, { remote: "slow", timeout: 4_000 }));
      const stalledSettled = stalled.then(
        () => "resolved",
        () => "rejected",
      );
      await expect
        .poll(async () => (await stageDirs(fx.objects())).length, { timeout: 3_000 })
        .toBe(1);
      const [active] = await stageDirs(fx.objects());

      await runQuarantinedGitFetch(fetchOptions(fx));

      expect(await stageDirs(fx.objects())).toContain(active);
      expect(await stalledSettled).toBe("rejected");
      expect(await stageDirs(fx.objects())).toEqual([]);
    },
    30_000,
  );
});

describe("runQuarantinedGitFetch: orphan sweep", () => {
  test("removes only abandoned stages that this daemon namespace owns", async () => {
    const fx = await createFixture();
    const seen = await observeOwnStageName(fx);
    const deadPid = await exitedPid();
    const old = new Date(Date.now() - 120_000);
    const own = `tmp_objdir-paseo-fetch-${seen.ns}-${process.pid}-${seen.instance}-AAAAAA`;
    const reusedPid = `tmp_objdir-paseo-fetch-${seen.ns}-${process.pid}-deadbeef-BBBBBB`;
    const dead = `tmp_objdir-paseo-fetch-${seen.ns}-${deadPid}-deadbeef-CCCCCC`;
    const deadFresh = `tmp_objdir-paseo-fetch-${seen.ns}-${deadPid}-deadbeef-DDDDDD`;
    const live = `tmp_objdir-paseo-fetch-${seen.ns}-${process.ppid}-deadbeef-EEEEEE`;
    const foreignNs = seen.ns === "00000000" ? "11111111" : "00000000";
    const foreign = `tmp_objdir-paseo-fetch-${foreignNs}-${deadPid}-deadbeef-FFFFFF`;
    for (const name of [own, reusedPid, dead, deadFresh, live, foreign]) {
      const dir = join(fx.objects(), name);
      await mkdir(join(dir, "pack"), { recursive: true });
      await writeFile(join(dir, "pack", "tmp_pack_x"), "partial");
      if (name !== deadFresh) await utimes(dir, old, old);
    }

    await runQuarantinedGitFetch(fetchOptions(fx));

    expect((await stageDirs(fx.objects())).sort()).toEqual([deadFresh, foreign, live].sort());
  });
});

describe("runQuarantinedGitFetch: repository layouts", () => {
  test("reuses the live objects when the checkout path contains the list separator", async () => {
    const fx = await createFixture();
    // The list separator (":" or ";") is what splits an unquoted alternate entry.
    const colonClone = join(fx.root, `work${delimiter}repo`);
    await fx.git(fx.root, ["clone", fx.remote, colonClone]);
    const oldTip = await fx.git(colonClone, ["rev-parse", "HEAD"]);
    await fx.commit(fx.work, "new.txt", "new\n");
    await fx.pushWork("main");
    const stagedObjects: string[] = [];
    const run: RunGitCommand = async (args, options) => {
      const result = await fx.run(args, options);
      const stageDir = options?.envOverlay?.GIT_OBJECT_DIRECTORY;
      if (args.includes("fetch") && stageDir) {
        const packDir = join(stageDir, "pack");
        const packs = existsSync(packDir) ? await readdir(packDir) : [];
        for (const idx of packs.filter((name) => name.endsWith(".idx"))) {
          stagedObjects.push(await fx.git(colonClone, ["verify-pack", "-v", join(packDir, idx)]));
        }
      }
      return result;
    };

    await runQuarantinedGitFetch(fetchOptions(fx, { cwd: colonClone, run }));

    expect(stagedObjects.length).toBeGreaterThan(0);
    expect(stagedObjects.join("\n")).not.toContain(oldTip);
  });

  test("keeps a partial clone partial: promisor pack kept, blobs stay lazy", async () => {
    const fx = await createFixture({ cloneArgs: ["--filter=blob:none", "--no-local"] });
    await fx.git(fx.clone, ["remote", "set-url", "origin", `file://${fx.remote}`]);
    const secret = "blob that must stay on the remote\n";
    await fx.commit(fx.work, "lazy.txt", secret);
    await fx.pushWork("main");
    const tip = await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]);
    const blob = await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main:lazy.txt"]);

    await runQuarantinedGitFetch(fetchOptions(fx));

    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/main"]).toBe(tip);
    const packs = await readdir(join(fx.objects(), "pack"));
    expect(packs.some((name) => name.endsWith(".promisor"))).toBe(true);
    await expect(
      fx.git(fx.clone, ["cat-file", "-e", blob], { GIT_NO_LAZY_FETCH: "1" }),
    ).rejects.toThrow();
    expect(await fx.git(fx.clone, ["show", "origin/main:lazy.txt"])).toBe(secret.trim());
    await expectNoQuarantineResidue(fx.objects());
  });

  test("works from a linked worktree and stages in the shared object store", async () => {
    const fx = await createFixture();
    const worktree = join(fx.root, "linked");
    await fx.git(fx.clone, ["worktree", "add", "-b", "linked-branch", worktree]);
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");

    await runQuarantinedGitFetch(fetchOptions(fx, { cwd: worktree }));

    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    await expectIntact(fx, worktree);
    await expectNoQuarantineResidue(fx.objects());
  });

  test("works from a subdirectory of the checkout", async () => {
    const fx = await createFixture();
    await fx.commit(fx.work, "sub/b.txt", "two\n");
    await fx.pushWork("main");
    await mkdir(join(fx.clone, "nested"), { recursive: true });

    await runQuarantinedGitFetch(fetchOptions(fx, { cwd: join(fx.clone, "nested") }));

    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    await expectNoQuarantineResidue(fx.objects());
  });

  test("updates a bare repository without creating reflogs", async () => {
    const fx = await createFixture();
    const bare = join(fx.root, "bare.git");
    await fx.git(fx.root, ["clone", "--bare", fx.remote, bare]);
    await fx.git(fx.root, [
      "--git-dir",
      bare,
      "config",
      "remote.origin.fetch",
      "+refs/heads/*:refs/remotes/origin/*",
    ]);
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");

    await runWithRepositoryRoot(bare, () =>
      runQuarantinedGitFetch(fetchOptions(fx, { cwd: bare })),
    );

    const refs = await fx.git(
      bare,
      ["for-each-ref", "--format=%(refname) %(objectname)", "refs/remotes"],
      {
        GIT_DIR: bare,
      },
    );
    expect(refs).toContain(
      `refs/remotes/origin/main ${await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"])}`,
    );
    expect(existsSync(join(bare, "logs", "refs", "remotes"))).toBe(false);
    await expectNoQuarantineResidue(join(bare, "objects"));
  });

  test("honors an inherited GIT_OBJECT_DIRECTORY", async () => {
    const fx = await createFixture();
    const custom = join(fx.root, "custom-objects");
    await mkdir(custom);
    const repo = join(fx.root, "custom-repo");
    await fx.git(fx.root, ["init", repo]);
    await fx.git(repo, ["remote", "add", "origin", fx.remote], { GIT_OBJECT_DIRECTORY: custom });

    await runQuarantinedGitFetch(
      fetchOptions(fx, { cwd: repo, envOverlay: { GIT_OBJECT_DIRECTORY: custom } }),
    );

    const oid = await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]);
    expect((await remoteTrackingRefs(fx, repo))["refs/remotes/origin/main"]).toBe(oid);
    await fx.git(repo, ["cat-file", "-e", oid], { GIT_OBJECT_DIRECTORY: custom });
    await expectNoQuarantineResidue(custom);
    expect(
      (await readdir(join(repo, ".git", "objects"))).filter((n) => /^[0-9a-f]{2}$/.test(n)),
    ).toEqual([]);
  });

  test("keeps working with `--reference` alternates", async () => {
    const fx = await createFixture();
    const borrowed = join(fx.root, "borrower");
    await fx.git(fx.root, ["clone", "--reference", fx.clone, fx.remote, borrowed]);
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");

    await runQuarantinedGitFetch(fetchOptions(fx, { cwd: borrowed }));

    expect((await remoteTrackingRefs(fx, borrowed))["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    await expectIntact(fx, borrowed);
    await expectNoQuarantineResidue(join(borrowed, ".git", "objects"));
  });

  test("works in a SHA-256 repository", async () => {
    const fx = await createFixture({ objectFormat: "sha256" });
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");

    await runQuarantinedGitFetch(fetchOptions(fx));

    expect((await remoteTrackingRefs(fx))["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    await expectIntact(fx);
  });

  test("works with the reftable ref backend", async (context) => {
    let fx: Fixture;
    try {
      fx = await createFixture({ refFormat: "reftable" });
    } catch {
      context.skip();
      return;
    }
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("gone");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.git(fx.work, ["push", "origin", "--delete", "gone"]);
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");

    await runQuarantinedGitFetch(fetchOptions(fx));

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    expect(refs["refs/remotes/origin/gone"]).toBeUndefined();
    await expectIntact(fx);
  });
});

describe("runQuarantinedGitFetch: Git older than 2.41", () => {
  test.each([
    { major: 2, minor: 39, patch: 0 },
    { major: 2, minor: 25, patch: 0 },
  ])("stages the transfer, promotes it, then updates refs offline: %j", async (version) => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("gone");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.git(fx.work, ["push", "origin", "--delete", "gone"]);
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");
    const fetches: string[][] = [];
    const run: RunGitCommand = (args, options) => {
      if (args.includes("fetch")) fetches.push(args);
      return fx.run(args, options);
    };

    await runQuarantinedGitFetch(fetchOptions(fx, { run }), {
      readGitVersion: async () => version,
    });

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    expect(refs["refs/remotes/origin/gone"]).toBeUndefined();
    expect(fetches).toHaveLength(2);
    expect(fetches[0]).toContain("--dry-run");
    expect(fetches[0]).not.toContain("--porcelain");
    expect(fetches[1]).not.toContain("--dry-run");
    await expectIntact(fx);
    await expectNoQuarantineResidue(fx.objects());
  });
});

describe("runQuarantinedGitFetch: Git older than 2.41 with a broken transfer", () => {
  posixOnly("a connectivity failure prunes and promotes nothing", async () => {
    const fx = await createFixture();
    await fx.git(fx.work, ["branch", "gone"]);
    await fx.pushWork("gone");
    await runQuarantinedGitFetch(fetchOptions(fx));
    await fx.git(fx.work, ["push", "origin", "--delete", "gone"]);
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.pushWork("main");
    const envOverlay = await omitTreesFromRemotePacks(fx);
    const before = await remoteTrackingRefs(fx);
    const packsBefore = await readdir(join(fx.objects(), "pack"));

    await expect(
      runQuarantinedGitFetch(fetchOptions(fx, { envOverlay }), {
        readGitVersion: async () => ({ major: 2, minor: 39, patch: 0 }),
      }),
    ).rejects.toThrow();

    expect(await remoteTrackingRefs(fx)).toEqual(before);
    expect(await readdir(join(fx.objects(), "pack"))).toEqual(packsBefore);
    await expectNoQuarantineResidue(fx.objects());
  });
});

describe("runQuarantinedGitFetch: Git older than 2.41 with a rejected ref", () => {
  test.each([0, 80])("applies the accepted updates after pruning %i branches", async (pruned) => {
    const fx = await createFixture();
    await fx.git(fx.work, ["checkout", "-q", "-b", "feat"]);
    await fx.commit(fx.work, "f1.txt", "f1\n");
    await fx.git(fx.work, ["checkout", "-q", "main"]);
    await fx.git(fx.clone, ["config", "remote.origin.fetch", "refs/heads/*:refs/remotes/origin/*"]);
    // 80 prune rows print before the rejection and exceed the runner's default stderr preview.
    const stale = Array.from({ length: pruned }, (_, index) => `stale-branch-${index}`);
    if (stale.length > 0) {
      const mainOid = await fx.git(fx.work, ["rev-parse", "refs/heads/main"]);
      await batchUpdateRefs(
        fx.work,
        stale.map((name) => ({
          action: "create",
          ref: `refs/heads/${name}`,
          target: mainOid,
        })),
      );
    }
    await fx.pushWork("feat", ...stale);
    await runQuarantinedGitFetch(fetchOptions(fx));
    await batchUpdateRefs(
      fx.remote,
      stale.map((name) => ({
        action: "delete",
        ref: `refs/heads/${name}`,
      })),
    );
    const featBefore = (await remoteTrackingRefs(fx))["refs/remotes/origin/feat"];
    await fx.commit(fx.work, "b.txt", "two\n");
    await fx.git(fx.work, ["checkout", "-q", "feat"]);
    await fx.git(fx.work, ["reset", "--hard", "HEAD~1"]);
    await fx.commit(fx.work, "rewritten.txt", "rewritten\n");
    await fx.git(fx.work, ["checkout", "-q", "main"]);
    await fx.pushWork("main", "feat");

    await expect(
      runQuarantinedGitFetch(fetchOptions(fx), {
        readGitVersion: async () => ({ major: 2, minor: 39, patch: 0 }),
      }),
    ).rejects.toThrow();

    const refs = await remoteTrackingRefs(fx);
    expect(refs["refs/remotes/origin/main"]).toBe(
      await fx.git(fx.root, ["--git-dir", fx.remote, "rev-parse", "main"]),
    );
    expect(refs["refs/remotes/origin/feat"]).toBe(featBefore);
    await expectIntact(fx);
    await expectNoQuarantineResidue(fx.objects());
  });
});

// ---- helpers that need Git's own wire protocol or process table ----

async function stageDirs(objectsDir: string): Promise<string[]> {
  return (await readdir(objectsDir)).filter((name) => name.startsWith("tmp_objdir-paseo-fetch-"));
}

/** Runs one fetch and reads the namespace and instance this process stamps on its stage dirs. */
async function observeOwnStageName(fx: Fixture): Promise<{ ns: string; instance: string }> {
  let name: string | undefined;
  const run: RunGitCommand = async (args, options) => {
    if (args.includes("fetch")) name = (await stageDirs(fx.objects()))[0];
    return fx.run(args, options);
  };
  await runQuarantinedGitFetch(fetchOptions(fx, { run }));
  const match = /^tmp_objdir-paseo-fetch-([0-9a-f]{8})-(\d+)-([0-9a-f]{8})-/.exec(name ?? "");
  if (!match) throw new Error(`Unexpected stage directory name: ${String(name)}`);
  expect(Number(match[2])).toBe(process.pid);
  return { ns: match[1]!, instance: match[3]! };
}

async function exitedPid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  return child.pid!;
}

/** Smart-HTTP remote that serves `git upload-pack`, then goes silent after `stallAfter` bytes. */
async function serveStallingHttpRemote(bare: string, stallAfter: number): Promise<string> {
  const children = new Set<ChildProcess>();
  const server = createServer((request, response) => {
    const protocol = request.headers["git-protocol"];
    const env = { ...process.env, GIT_PROTOCOL: typeof protocol === "string" ? protocol : "" };
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (request.method === "GET" && url.pathname.endsWith("/info/refs")) {
      response.writeHead(200, {
        "Content-Type": "application/x-git-upload-pack-advertisement",
        "Cache-Control": "no-cache",
      });
      if (!env.GIT_PROTOCOL.includes("version=2")) {
        const banner = "# service=git-upload-pack\n";
        response.write(`${(banner.length + 4).toString(16).padStart(4, "0")}${banner}0000`);
      }
      const child = spawn("git", ["upload-pack", "--stateless-rpc", "--advertise-refs", bare], {
        env,
        stdio: ["ignore", "pipe", "ignore"],
      });
      children.add(child);
      child.stdout.pipe(response);
      return;
    }
    response.writeHead(200, {
      "Content-Type": "application/x-git-upload-pack-result",
      "Cache-Control": "no-cache",
    });
    const child = spawn("git", ["upload-pack", "--stateless-rpc", bare], {
      env,
      stdio: ["pipe", "pipe", "ignore"],
    });
    children.add(child);
    pipeRequestBody(request, child);
    let sent = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      const room = stallAfter - sent;
      if (room <= 0) return;
      response.write(chunk.subarray(0, room));
      sent += Math.min(room, chunk.length);
    });
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
  });
  server.on("close", () => {
    for (const child of children) child.kill("SIGKILL");
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP address");
  return `http://127.0.0.1:${address.port}/remote.git`;
}

function pipeRequestBody(request: IncomingMessage, child: ChildProcess): void {
  const source =
    request.headers["content-encoding"] === "gzip" ? request.pipe(createGunzip()) : request;
  source.pipe(child.stdin!);
}
