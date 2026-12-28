import { describe, expect, test } from "vitest";
import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { createTempDir } from "../test-utils/temp-dir.js";
import pino from "pino";

import {
  buildBackgroundFetchEnvOverlay,
  diffWorkspaceGitRefs,
  diffWorkspaceGitRemoteRefs,
  fetchWorkspaceGitRemotes,
  isGitFetchAuthError,
  parseWorkspaceGitRefs,
} from "./workspace-git-fetch.js";
import { WorkspaceGitServiceImpl } from "./workspace-git-service.js";
import { runGitRepositoryOperation } from "../utils/git-repository-queue.js";
import { isGitVersionAtLeast, readGitVersion } from "../utils/git-version.js";
import { runGitCommand, type RunGitCommand } from "../utils/run-git-command.js";
import { execFileSync } from "node:child_process";
import { readdir } from "node:fs/promises";

// Git 2.41 added `fetch --porcelain`, which enables the 1-spawn dry-run no-op fast path.
const SUPPORTS_FETCH_PORCELAIN = isGitVersionAtLeast(await readGitVersion(), [2, 41]);

describe("buildBackgroundFetchEnvOverlay", () => {
  test("disables terminal and GUI prompts while guarding Linux headless D-Bus autolaunch", async () => {
    await expect(
      buildBackgroundFetchEnvOverlay({
        platform: "linux",
        env: {},
        uid: 0,
        socketExists: () => false,
      }),
    ).resolves.toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "0",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
    });

    await expect(
      buildBackgroundFetchEnvOverlay({
        platform: "linux",
        env: { DBUS_SESSION_BUS_ADDRESS: "autolaunch:" },
        uid: 1000,
        socketExists: () => false,
      }),
    ).resolves.toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "0",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/dev/null",
    });
  });

  test("preserves explicit DBUS_SESSION_BUS_ADDRESS and resolves existing runtime bus sockets", async () => {
    await expect(
      buildBackgroundFetchEnvOverlay({
        platform: "linux",
        env: { DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus" },
        uid: 1000,
        socketExists: () => false,
      }),
    ).resolves.toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "0",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
    });

    await expect(
      buildBackgroundFetchEnvOverlay({
        platform: "linux",
        env: { XDG_RUNTIME_DIR: "/run/user/1000" },
        uid: 1000,
        socketExists: (socketPath) => socketPath === "/run/user/1000/bus",
      }),
    ).resolves.toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "0",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });

    // Systemd service with unset XDG_RUNTIME_DIR and DBUS_SESSION_BUS_ADDRESS,
    // but an active logind runtime socket at /run/user/<uid>/bus.
    await expect(
      buildBackgroundFetchEnvOverlay({
        platform: "linux",
        env: {},
        uid: 1000,
        socketExists: (socketPath) => socketPath === "/run/user/1000/bus",
      }),
    ).resolves.toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "0",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });

    await expect(
      buildBackgroundFetchEnvOverlay({
        platform: "linux",
        env: { DBUS_SESSION_BUS_ADDRESS: "autolaunch:" },
        uid: 1000,
        socketExists: (socketPath) => socketPath === "/run/user/1000/bus",
      }),
    ).resolves.toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_ASKPASS: "",
      GCM_INTERACTIVE: "0",
      SSH_ASKPASS: "",
      SSH_ASKPASS_REQUIRE: "never",
      DBUS_SESSION_BUS_ADDRESS: "unix:path=/run/user/1000/bus",
    });
  });

  test("omits DBUS_SESSION_BUS_ADDRESS on non-Linux platforms", async () => {
    for (const platform of ["darwin", "win32"] as const) {
      await expect(
        buildBackgroundFetchEnvOverlay({
          platform,
          env: {},
          uid: null,
          socketExists: () => false,
        }),
      ).resolves.toEqual({
        GIT_TERMINAL_PROMPT: "0",
        GIT_ASKPASS: "",
        GCM_INTERACTIVE: "0",
        SSH_ASKPASS: "",
        SSH_ASKPASS_REQUIRE: "never",
      });
    }
  });
});

describe("workspace Git remote refs", () => {
  test("runs the complete fetch through the supplied Git runner", async () => {
    const objectsDir = await createTempDir("paseo-fetch-objects-");
    const commands: string[][] = [];
    const fetchOverlays: Array<Record<string, string | undefined> | undefined> = [];
    let refRead = 0;
    const expectedOverlay = await buildBackgroundFetchEnvOverlay();
    const oldOid = "a".repeat(40);
    const newOid = "b".repeat(40);
    const run: RunGitCommand = async (args, options) => {
      commands.push(args);
      let stdout = "";
      if (args[0] === "for-each-ref") {
        stdout = `refs/remotes/origin/main\0${refRead++ === 0 ? oldOid : newOid}`;
      } else if (args[0] === "rev-parse") {
        stdout = `${objectsDir}\n`;
      } else if (args.includes("fetch")) {
        expect(options.envOverlay).toMatchObject(expectedOverlay);
        fetchOverlays.push(options.envOverlay);
        stdout = `  ${oldOid} ${newOid} refs/remotes/origin/main\n`;
      }
      return { stdout, stderr: "", truncated: false, exitCode: 0, signal: null };
    };

    await expect(
      fetchWorkspaceGitRemotes("/repo", { onRefSnapshot() {} }, run, ORIGIN_ONLY),
    ).resolves.toMatchObject({
      changes: [{ kind: "moved", ref: "origin/main", beforeOid: oldOid, afterOid: newOid }],
      failures: [],
    });
    // The command sequence after the first fetch depends on the installed Git (see
    // git-quarantined-fetch.test.ts); every Git stages the first transfer.
    expect(fetchOverlays[0]?.GIT_OBJECT_DIRECTORY).toContain("tmp_objdir-paseo-fetch-");
    const subcommands = commands.map(gitSubcommand);
    expect(subcommands[0]).toBe("for-each-ref");
    expect(subcommands.at(-1)).toBe("for-each-ref");
  });

  test("parses refs for semantic before/after comparison", () => {
    expect(
      parseWorkspaceGitRefs(
        [
          "refs/remotes/origin/main\0aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          "refs/remotes/upstream/topic\0bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
          "refs/heads/main\0cccccccccccccccccccccccccccccccccccccccc",
        ].join("\n"),
      ),
    ).toEqual(
      new Map([
        ["refs/remotes/origin/main", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"],
        ["refs/remotes/upstream/topic", "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"],
        ["refs/heads/main", "cccccccccccccccccccccccccccccccccccccccc"],
      ]),
    );
  });

  test("distinguishes remote changes from concurrent local ref changes", () => {
    expect(
      diffWorkspaceGitRefs(
        new Map([
          ["refs/remotes/origin/main", "aaaaaaaa"],
          ["refs/heads/topic", "bbbbbbbb"],
        ]),
        new Map([
          ["refs/remotes/origin/main", "cccccccc"],
          ["refs/heads/topic", "dddddddd"],
        ]),
      ),
    ).toEqual({
      remoteChanges: [
        {
          kind: "moved",
          ref: "origin/main",
          beforeOid: "aaaaaaaa",
          afterOid: "cccccccc",
        },
      ],
      nonRemoteRefsChanged: true,
    });
  });

  test("reports added, changed, and deleted remote refs", () => {
    expect(
      diffWorkspaceGitRemoteRefs(
        new Map([
          ["origin/main", "aaaaaaaa"],
          ["origin/deleted", "bbbbbbbb"],
          ["origin/unchanged", "cccccccc"],
        ]),
        new Map([
          ["origin/main", "dddddddd"],
          ["origin/added", "eeeeeeee"],
          ["origin/unchanged", "cccccccc"],
        ]),
      ),
    ).toEqual([
      {
        kind: "moved",
        ref: "origin/main",
        beforeOid: "aaaaaaaa",
        afterOid: "dddddddd",
      },
      { kind: "added", ref: "origin/added", afterOid: "eeeeeeee" },
      { kind: "deleted", ref: "origin/deleted", beforeOid: "bbbbbbbb" },
    ]);
  });
});

// Serve a real bare repository over Git's dumb HTTP transport, behind Basic authentication.
// Both the authentication challenge and successful fetch exercise Git itself.
async function withAuthenticatedRemote(
  verify: (fixture: {
    cwd: string;
    run: RunGitCommand;
    root: string;
    origin: string;
    expectedOid: string;
  }) => Promise<void>,
): Promise<void> {
  const root = await createTempDir("paseo-fetch-auth-");
  const cwd = join(root, "checkout");
  const remote = join(root, "remote.git");
  const emptyConfig = join(root, "gitconfig");
  const askpass = join(root, "askpass.sh");
  const marker = join(root, "prompts");
  await writeFile(emptyConfig, "");
  await writeFile(
    askpass,
    `#!/bin/sh\nprintf 'prompt\\n' >> '${marker.replaceAll("'", "'\\''")}'\nexit 1\n`,
  );
  await chmod(askpass, 0o755);
  const askpassCommand = askpass;
  const run: RunGitCommand = (args, options) =>
    runGitCommand(args, {
      ...options,
      env: {
        ...options.env,
        GIT_CONFIG_GLOBAL: emptyConfig,
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_ASKPASS: askpassCommand,
        SSH_ASKPASS: askpassCommand,
      },
    });
  const server = createServer(async (request, response) => {
    if (
      request.headers.authorization !== `Basic ${Buffer.from("fixture:secret").toString("base64")}`
    ) {
      response.writeHead(401, { "WWW-Authenticate": 'Basic realm="git-test"' });
      response.end();
      return;
    }
    const pathname = new URL(request.url!, "http://localhost").pathname;
    try {
      const contents = await readFile(join(root, pathname));
      response.writeHead(200, { "Content-Type": "application/octet-stream" });
      response.end(contents);
    } catch {
      response.writeHead(404);
      response.end();
    }
  });
  try {
    await run(["init", "--initial-branch=main", cwd], { cwd: root });
    await run(
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ],
      { cwd },
    );
    await run(["clone", "--bare", cwd, remote], { cwd: root });
    await run(["--git-dir", remote, "update-server-info"], { cwd: root });
    await run(["config", "credential.helper", ""], { cwd });
    await run(["config", "core.askPass", askpassCommand], { cwd });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Expected TCP server");
    const origin = `http://127.0.0.1:${address.port}/remote.git`;
    await run(["remote", "add", "origin", origin], { cwd });
    const expectedOid = (await run(["rev-parse", "HEAD"], { cwd })).stdout.trim();
    await verify({ cwd, run, root, origin, expectedOid });
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test.skipIf(process.platform === "win32")(
  "background fetches never invoke askpass when credentials are missing",
  async () => {
    await withAuthenticatedRemote(async ({ cwd, run, root }) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await fetchWorkspaceGitRemotes(
          cwd,
          { onRefSnapshot() {} },
          run,
          ORIGIN_ONLY,
        );
        expect(String(result.failures[0]?.error)).toContain("unable to get password");
        expect(isGitFetchAuthError(result.failures[0]?.error)).toBe(true);
      }
      await expect(readFile(join(root, "prompts"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
);

test.skipIf(process.platform === "win32")(
  "background fetches still use stored credentials",
  async () => {
    await withAuthenticatedRemote(async ({ cwd, run, root, origin, expectedOid }) => {
      const credentials = join(root, "credentials");
      await writeFile(credentials, origin.replace("http://", "http://fixture:secret@") + "\n");
      await run(["config", "credential.helper", `store --file="${credentials}"`], { cwd });

      const result = await fetchWorkspaceGitRemotes(cwd, { onRefSnapshot() {} }, run, ORIGIN_ONLY);

      expect(result.failures).toEqual([]);
      expect(result.changes).toContainEqual({
        kind: "added",
        ref: "origin/main",
        afterOid: expectedOid,
      });
      expect((await run(["rev-parse", "refs/remotes/origin/main"], { cwd })).stdout.trim()).toBe(
        expectedOid,
      );
      await expect(readFile(join(root, "prompts"), "utf8")).rejects.toMatchObject({
        code: "ENOENT",
      });
    });
  },
);

test.skipIf(process.platform === "win32")(
  "background fetches pass DBUS_SESSION_BUS_ADDRESS=unix:path=/dev/null to credential helpers on headless Linux",
  async () => {
    for (const initialDbus of [undefined, "autolaunch:", "unix:path=/tmp/live-session-bus"]) {
      await withAuthenticatedRemote(async ({ cwd, run, root }) => {
        const captureFile = join(root, "helper-env.txt");
        const helperScript = join(root, "credential-helper.sh");
        await writeFile(
          helperScript,
          [
            "#!/bin/sh",
            `printf 'DBUS=%s\\nSSH_ASKPASS=%s\\nSSH_ASKPASS_REQUIRE=%s\\nGIT_TERMINAL_PROMPT=%s\\nGIT_ASKPASS=%s\\nGCM_INTERACTIVE=%s\\n' \\`,
            '  "${DBUS_SESSION_BUS_ADDRESS-<unset>}" \\',
            '  "${SSH_ASKPASS-<unset>}" \\',
            '  "${SSH_ASKPASS_REQUIRE-<unset>}" \\',
            '  "${GIT_TERMINAL_PROMPT-<unset>}" \\',
            '  "${GIT_ASKPASS-<unset>}" \\',
            '  "${GCM_INTERACTIVE-<unset>}" \\',
            `  > '${captureFile.replaceAll("'", "'\\''")}'`,
            "exit 1",
            "",
          ].join("\n"),
        );
        await chmod(helperScript, 0o755);
        await run(["config", "credential.helper", helperScript], { cwd });

        const headlessEnv =
          initialDbus === undefined ? {} : { DBUS_SESSION_BUS_ADDRESS: initialDbus };
        const headlessRun: RunGitCommand = (args, options) =>
          run(args, {
            ...options,
            env: {
              ...options.env,
              ...headlessEnv,
            },
          });

        const result = await fetchWorkspaceGitRemotes(cwd, { onRefSnapshot() {} }, headlessRun, {
          remotes: ["origin"],
          platform: "linux",
          env: headlessEnv,
          uid: 999_999,
          socketExists: () => false,
        });

        expect(isGitFetchAuthError(result.failures[0]?.error)).toBe(true);
        const captured = await readFile(captureFile, "utf8");
        const expectedDbus =
          initialDbus === undefined || initialDbus === "autolaunch:"
            ? "unix:path=/dev/null"
            : initialDbus;
        expect(captured).toBe(
          [
            `DBUS=${expectedDbus}`,
            "SSH_ASKPASS=",
            "SSH_ASKPASS_REQUIRE=never",
            "GIT_TERMINAL_PROMPT=0",
            "GIT_ASKPASS=",
            "GCM_INTERACTIVE=0",
            "",
          ].join("\n"),
        );
      });
    }
  },
);

describe("isGitFetchAuthError", () => {
  test.each([
    new Error("fatal: could not read Username for 'https://github.com': terminal prompts disabled"),
    // What Git says instead when `credential.interactive=false`.
    new Error("fatal: unable to get password from user"),
    new Error(
      "fatal: could not read Password for 'https://example.com': terminal prompts disabled",
    ),
    new Error("fatal: Authentication failed for 'https://github.com/org/repo.git/'"),
    new Error("remote: Invalid username or token. Password authentication is not supported"),
    new Error(
      "fatal: unable to access 'https://example.com/repo.git/': The requested URL returned error: 401",
    ),
    new Error(
      "fatal: unable to access 'https://example.com/repo.git/': The requested URL returned error: 403",
    ),
    new Error("Logon failed, use ctrl+c to cancel basic credential prompt."),
    new Error(
      "git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.",
    ),
    new Error("Host key verification failed.\nfatal: Could not read from remote repository."),
    new Error("Received disconnect from 1.2.3.4 port 22:2: Too many authentication failures"),
  ])("classifies auth/credential failure as auth error: %s", (error) => {
    expect(isGitFetchAuthError(error)).toBe(true);
  });

  test.each([
    new Error("Git command timed out after 120000ms: git fetch origin --prune"),
    new Error(
      "ssh: Could not resolve hostname github.com: Temporary failure in name resolution\nfatal: Could not read from remote repository.",
    ),
    new Error(
      "fatal: unable to access 'https://github.com/org/repo.git/': Failed to connect to github.com port 443: Connection timed out",
    ),
    new Error(
      "fatal: unable to access 'https://github.com/org/repo.git/': The requested URL returned error: 503",
    ),
    new Error(
      "fatal: unable to access 'https://github.com/org/repo.git/': The requested URL returned error: 429",
    ),
    new Error("error: RPC failed; curl 56 Recv failure: Connection reset by peer"),
  ])("classifies network/timeout/server failure as transient: %s", (error) => {
    expect(isGitFetchAuthError(error)).toBe(false);
  });
});

const ORIGIN_ONLY = { remotes: ["origin"] };

// Real-Git fixtures: a local remote plus a clone that the background fetch maintains.
interface LocalRemoteFixture {
  root: string;
  clone: string;
  remote: string;
  work: string;
  git: (cwd: string, args: string[]) => string;
  run: RunGitCommand;
}

async function withLocalRemote(
  verify: (fixture: LocalRemoteFixture) => Promise<void>,
): Promise<void> {
  const root = await createTempDir("paseo-fetch-local-");
  const config = join(root, "gitconfig");
  await writeFile(
    config,
    "[user]\n\tname = Fixture\n\temail = fixture@example.invalid\n[init]\n\tdefaultBranch = main\n[fetch]\n\tunpackLimit = 1\n[gc]\n\tauto = 0\n",
  );
  const env = { ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" };
  const git = (cwd: string, args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  const clone = join(root, "clone");
  git(root, ["init", "--bare", remote]);
  git(root, ["init", work]);
  git(work, ["remote", "add", "origin", remote]);
  await writeFile(join(work, "a.txt"), "one\n");
  git(work, ["add", "a.txt"]);
  git(work, ["commit", "-m", "one"]);
  git(work, ["push", "origin", "main"]);
  git(root, ["clone", remote, clone]);
  const run: RunGitCommand = (args, options) =>
    runGitCommand(args, {
      ...options,
      env: { ...options.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1" },
    });
  await verify({ root, clone, remote, work, git, run });
}

async function expectObjectStoreClean(clone: string): Promise<void> {
  const objects = join(clone, ".git", "objects");
  expect((await readdir(objects)).filter((name) => name.startsWith("tmp_"))).toEqual([]);
  expect((await readdir(join(objects, "pack"))).filter((name) => name.startsWith("tmp_"))).toEqual(
    [],
  );
}

describe("fetchWorkspaceGitRemotes against a real remote", () => {
  test.skipIf(process.platform === "win32")(
    "a timed-out fetch reports the error and leaves the object store clean",
    async () => {
      await withLocalRemote(async ({ root, clone, work, git, run }) => {
        await writeFile(join(work, "big.bin"), randomBytes(1_500_000));
        git(work, ["add", "big.bin"]);
        git(work, ["commit", "-m", "big"]);
        git(work, ["push", "origin", "main"]);
        const script = join(root, "stall.sh");
        await writeFile(script, '#!/bin/sh\ngit upload-pack "$@" | head -c 524288\nsleep 30\n');
        await chmod(script, 0o755);
        git(clone, ["config", "remote.origin.uploadpack", script]);
        const before = git(clone, ["rev-parse", "refs/remotes/origin/main"]);
        const quickTimeout: RunGitCommand = (args, options) =>
          run(args, { ...options, timeout: options.timeout === 120_000 ? 1_500 : options.timeout });

        const result = await fetchWorkspaceGitRemotes(
          clone,
          { onRefSnapshot() {} },
          quickTimeout,
          ORIGIN_ONLY,
        );

        expect(String(result.failures[0]?.error)).toContain("timed out");
        expect(result.changes).toEqual([]);
        expect(git(clone, ["rev-parse", "refs/remotes/origin/main"])).toBe(before);
        await new Promise((resolve) => setTimeout(resolve, 400));
        await expectObjectStoreClean(clone);

        // The next refresh after the transfer recovers advances the tracked ref.
        git(clone, ["config", "--unset", "remote.origin.uploadpack"]);
        const recovered = await fetchWorkspaceGitRemotes(
          clone,
          { onRefSnapshot() {} },
          run,
          ORIGIN_ONLY,
        );
        expect(recovered.failures).toEqual([]);
        expect(recovered.changes).toContainEqual(
          expect.objectContaining({ kind: "moved", ref: "origin/main", beforeOid: before }),
        );
        await expectObjectStoreClean(clone);
      });
    },
    30_000,
  );

  test("a partly rejected fetch still reports the refs that did move", async () => {
    await withLocalRemote(async ({ clone, work, git, run }) => {
      git(work, ["checkout", "-b", "feat"]);
      await writeFile(join(work, "f.txt"), "f\n");
      git(work, ["add", "f.txt"]);
      git(work, ["commit", "-m", "feat"]);
      git(work, ["push", "origin", "feat"]);
      git(work, ["checkout", "main"]);
      git(clone, ["config", "remote.origin.fetch", "refs/heads/*:refs/remotes/origin/*"]);
      await fetchWorkspaceGitRemotes(clone, { onRefSnapshot() {} }, run, ORIGIN_ONLY);
      await writeFile(join(work, "b.txt"), "b\n");
      git(work, ["add", "b.txt"]);
      git(work, ["commit", "-m", "two"]);
      git(work, ["checkout", "feat"]);
      git(work, ["reset", "--hard", "HEAD~1"]);
      await writeFile(join(work, "g.txt"), "g\n");
      git(work, ["add", "g.txt"]);
      git(work, ["commit", "-m", "rewritten"]);
      git(work, ["push", "--force", "origin", "main", "feat"]);

      const result = await fetchWorkspaceGitRemotes(
        clone,
        { onRefSnapshot() {} },
        run,
        ORIGIN_ONLY,
      );

      expect(String(result.failures[0]?.error)).toContain("origin/feat");
      expect(result.changes).toContainEqual(
        expect.objectContaining({ kind: "moved", ref: "origin/main" }),
      );
      expect(changedRefs(result)).not.toContain("origin/feat");
      await expectObjectStoreClean(clone);
    });
  });

  test("warm fetch with memoized objectsDir skips rev-parse and detects subsequent remote updates accurately", async () => {
    await withLocalRemote(async ({ clone, work, git, run }) => {
      // Cold fetch resolves objectsDir and warms knownRefs.
      const coldResult = await fetchWorkspaceGitRemotes(
        clone,
        { onRefSnapshot() {} },
        run,
        ORIGIN_ONLY,
      );
      expect(coldResult.failures).toEqual([]);
      expect(coldResult.objectsDir).toBeTruthy();

      // Warm no-op fetch reports no changes and skips rev-parse.
      const noOpCommands: string[][] = [];
      const countingRun: RunGitCommand = (args, opts) => {
        noOpCommands.push(args);
        return run(args, opts);
      };
      const noOpResult = await fetchWorkspaceGitRemotes(
        clone,
        { onRefSnapshot() {} },
        countingRun,
        {
          remotes: ["origin"],
          objectsDir: coldResult.objectsDir,
          skipRefSnapshotsWhenNoOp: true,
        },
      );
      expect(noOpResult.failures).toEqual([]);
      expect(noOpResult.changes).toEqual([]);
      expect(noOpResult.nonRemoteRefsChanged).toBe(false);
      expect(noOpCommands.map(gitSubcommand)).not.toContain("rev-parse");

      // Make a local commit on clone (must NOT be misclassified as nonRemoteRefsChanged on the next remote update).
      await writeFile(join(clone, "local-only.txt"), "local\n");
      git(clone, ["add", "local-only.txt"]);
      git(clone, ["commit", "-m", "local commit"]);

      // Advance origin/main on the remote, then run another warm fetch with memoized objectsDir.
      const beforeOriginMain = git(clone, ["rev-parse", "refs/remotes/origin/main"]);
      await writeFile(join(work, "remote-advance.txt"), "remote\n");
      git(work, ["add", "remote-advance.txt"]);
      git(work, ["commit", "-m", "remote advance"]);
      git(work, ["push", "origin", "main"]);
      const expectedAfterOriginMain = git(work, ["rev-parse", "HEAD"]);

      const updateCommands: string[][] = [];
      const updatePhases: Array<"before" | "after"> = [];
      const updateRun: RunGitCommand = (args, opts) => {
        updateCommands.push(args);
        return run(args, opts);
      };
      const updateResult = await fetchWorkspaceGitRemotes(
        clone,
        {
          onRefSnapshot(phase) {
            updatePhases.push(phase);
          },
        },
        updateRun,
        {
          remotes: ["origin"],
          objectsDir: coldResult.objectsDir,
          skipRefSnapshotsWhenNoOp: true,
        },
      );
      expect(updateResult.failures).toEqual([]);
      expect(updateResult.nonRemoteRefsChanged).toBe(false);
      expect(updateResult.changes).toContainEqual({
        kind: "moved",
        ref: "origin/main",
        beforeOid: beforeOriginMain,
        afterOid: expectedAfterOriginMain,
      });
      expect(updatePhases).toEqual(["before", "after"]);
      // Skipped rev-parse --git-path objects, captured exact before/after snapshots around publishRefs.
      const updateSubcommands = updateCommands.map(gitSubcommand);
      expect(updateSubcommands).not.toContain("rev-parse");
      expect(countGitSubcommand(updateSubcommands, "for-each-ref")).toBe(2);
      await expectObjectStoreClean(clone);
    });
  });

  test.skipIf(!SUPPORTS_FETCH_PORCELAIN)(
    "warm no-op fetch with memoized objectsDir reads no refs on Git 2.41+",
    async () => {
      await withLocalRemote(async ({ clone, run }) => {
        const coldResult = await fetchWorkspaceGitRemotes(
          clone,
          { onRefSnapshot() {} },
          run,
          ORIGIN_ONLY,
        );
        expect(coldResult.failures).toEqual([]);
        expect(coldResult.objectsDir).toBeTruthy();

        const noOpCommands: string[][] = [];
        const noOpPhases: Array<"before" | "after"> = [];
        const countingRun: RunGitCommand = (args, opts) => {
          noOpCommands.push(args);
          return run(args, opts);
        };
        const noOpResult = await fetchWorkspaceGitRemotes(
          clone,
          {
            onRefSnapshot(phase) {
              noOpPhases.push(phase);
            },
          },
          countingRun,
          {
            remotes: ["origin"],
            // The test runner presets GIT_SSH_COMMAND; production reads core.sshCommand.
            env: {},
            objectsDir: coldResult.objectsDir,
            skipRefSnapshotsWhenNoOp: true,
          },
        );
        expect(noOpResult.failures).toEqual([]);
        expect(noOpResult.changes).toEqual([]);
        expect(noOpResult.nonRemoteRefsChanged).toBe(false);
        expect(noOpPhases).toEqual([]);
        expect(noOpCommands.map(gitSubcommand)).toEqual(["config", "fetch"]);
      });
    },
  );
});

async function addUpstreamRemote({ root, clone, remote, git }: LocalRemoteFixture): Promise<{
  advance: () => Promise<string>;
}> {
  const upstream = join(root, "upstream.git");
  const upstreamWork = join(root, "upstream-work");
  git(root, ["clone", "--bare", remote, upstream]);
  git(root, ["clone", upstream, upstreamWork]);
  git(clone, ["remote", "add", "upstream", upstream]);
  git(clone, ["fetch", "upstream"]);
  return {
    async advance() {
      await writeFile(join(upstreamWork, "upstream.txt"), "upstream\n");
      git(upstreamWork, ["add", "upstream.txt"]);
      git(upstreamWork, ["commit", "-m", "upstream advance"]);
      git(upstreamWork, ["push", "origin", "main"]);
      return git(upstreamWork, ["rev-parse", "HEAD"]);
    },
  };
}

async function advanceOrigin({ work, git }: LocalRemoteFixture): Promise<string> {
  await writeFile(join(work, "origin.txt"), "origin\n");
  git(work, ["add", "origin.txt"]);
  git(work, ["commit", "-m", "origin advance"]);
  git(work, ["push", "origin", "main"]);
  return git(work, ["rev-parse", "HEAD"]);
}

describe("fetchWorkspaceGitRemotes with several remotes", () => {
  test("refreshes a fork's upstream along with origin", async () => {
    await withLocalRemote(async (fixture) => {
      const { clone, git, run } = fixture;
      const upstream = await addUpstreamRemote(fixture);
      const originHead = await advanceOrigin(fixture);
      const upstreamHead = await upstream.advance();

      const result = await fetchWorkspaceGitRemotes(clone, { onRefSnapshot() {} }, run, {
        remotes: ["origin", "upstream"],
      });

      expect(result.failures).toEqual([]);
      expect(changedRefs(result)).toEqual(expect.arrayContaining(["origin/main", "upstream/main"]));
      expect(git(clone, ["rev-parse", "refs/remotes/origin/main"])).toBe(originHead);
      expect(git(clone, ["rev-parse", "refs/remotes/upstream/main"])).toBe(upstreamHead);
      await expectObjectStoreClean(clone);
    });
  });

  test("an observed checkout that tracks upstream is kept fresh in the background", async () => {
    await withLocalRemote(async (fixture) => {
      const { root, clone, git } = fixture;
      const upstream = await addUpstreamRemote(fixture);
      git(clone, ["checkout", "-b", "feature", "--track", "upstream/main"]);
      const upstreamHead = await upstream.advance();
      let reportFetched: (remotes: readonly string[]) => void = () => {};
      const fetched = new Promise<readonly string[]>((resolve) => {
        reportFetched = resolve;
      });
      const service = new WorkspaceGitServiceImpl({
        logger: pino({ level: "silent" }),
        paseoHome: join(root, "paseo-home"),
        deps: {
          runGitFetch: async (cwd, observer, run, options) => {
            const result = await fetchWorkspaceGitRemotes(cwd, observer, run, options);
            reportFetched(options.remotes);
            return result;
          },
        },
      });
      const subscription = service.registerWorkspace({ cwd: clone }, ignoreSnapshot);

      try {
        await expect(fetched).resolves.toContain("upstream");
        expect(git(clone, ["rev-parse", "refs/remotes/upstream/main"])).toBe(upstreamHead);
      } finally {
        subscription.unsubscribe();
        await service.dispose();
      }
    });
  });

  test("publishes the remotes that succeed and names the one that failed", async () => {
    await withLocalRemote(async (fixture) => {
      const { root, clone, git, run } = fixture;
      await addUpstreamRemote(fixture);
      git(clone, ["remote", "set-url", "upstream", join(root, "gone.git")]);
      const originHead = await advanceOrigin(fixture);

      const result = await fetchWorkspaceGitRemotes(clone, { onRefSnapshot() {} }, run, {
        remotes: ["upstream", "origin"],
      });

      expect(failedRemotes(result)).toEqual(["upstream"]);
      expect(changedRefs(result)).toContain("origin/main");
      expect(git(clone, ["rev-parse", "refs/remotes/origin/main"])).toBe(originHead);
    });
  });

  test("lets a waiting operation run between two remotes", async () => {
    await withLocalRemote(async (fixture) => {
      const { clone, git, run } = fixture;
      const upstream = await addUpstreamRemote(fixture);
      const originHead = await advanceOrigin(fixture);
      const upstreamBefore = git(clone, ["rev-parse", "refs/remotes/upstream/main"]);
      const upstreamHead = await upstream.advance();
      const readBothRefs = async () => [
        git(clone, ["rev-parse", "refs/remotes/origin/main"]),
        git(clone, ["rev-parse", "refs/remotes/upstream/main"]),
      ];
      let waiting: Promise<string[]> | null = null;
      const submitDuringFirstFetch: RunGitCommand = (args, options) => {
        if (gitSubcommand(args) === "fetch") {
          waiting ??= runGitRepositoryOperation(clone, readBothRefs);
        }
        return run(args, options);
      };

      await fetchWorkspaceGitRemotes(clone, { onRefSnapshot() {} }, submitDuringFirstFetch, {
        remotes: ["origin", "upstream"],
      });

      await expect(waiting).resolves.toEqual([originHead, upstreamBefore]);
      expect(git(clone, ["rev-parse", "refs/remotes/upstream/main"])).toBe(upstreamHead);
    });
  });
});

describe.skipIf(process.platform === "win32")("background fetch SSH and credential guards", () => {
  // A stand-in `ssh` that records its arguments and serves the repository locally.
  async function createSshProgram(
    root: string,
  ): Promise<{ program: string; directory: string; log: string }> {
    const directory = join(root, "bin");
    const program = join(directory, "ssh");
    const log = join(root, "ssh.log");
    await mkdir(directory);
    await writeFile(
      program,
      `#!/bin/sh\necho "$*" >> "${log}"\nfor command; do :; done\neval "$command"\n`,
    );
    await chmod(program, 0o755);
    return { program, directory, log };
  }

  interface SshCase {
    name: string;
    env: (program: string) => Record<string, string>;
    coreSshCommand?: (program: string) => string;
    sshVariant?: string;
    /** The identity file that reaches ssh, showing which configured command ran. */
    identity: string | null;
    batchModeFlags: number;
  }

  const cases: SshCase[] = [
    { name: "default ssh", env: () => ({}), identity: null, batchModeFlags: 1 },
    {
      name: "GIT_SSH_COMMAND over core.sshCommand",
      env: (program) => ({ GIT_SSH_COMMAND: `"${program}" -i from-env` }),
      coreSshCommand: (program) => `"${program}" -i from-config`,
      identity: "from-env",
      batchModeFlags: 1,
    },
    {
      name: "core.sshCommand",
      env: () => ({}),
      coreSshCommand: (program) => `"${program}" -i from-config`,
      identity: "from-config",
      batchModeFlags: 1,
    },
    {
      name: "a command that already sets BatchMode",
      env: (program) => ({ GIT_SSH_COMMAND: `"${program}" -o BatchMode=yes` }),
      identity: null,
      batchModeFlags: 1,
    },
    {
      name: "a command that turns BatchMode off",
      env: (program) => ({ GIT_SSH_COMMAND: `"${program}" -o BatchMode=no` }),
      identity: null,
      batchModeFlags: 1,
    },
    {
      name: "a wrapper declared as a simple SSH variant",
      env: () => ({}),
      coreSshCommand: (program) => `"${program}"`,
      sshVariant: "simple",
      identity: null,
      batchModeFlags: 0,
    },
    {
      // Git reads any variant it does not list as OpenSSH, and matches names by case.
      name: "a variant value Git treats as OpenSSH",
      env: () => ({}),
      coreSshCommand: (program) => `"${program}"`,
      sshVariant: "SSH",
      identity: null,
      batchModeFlags: 1,
    },
    {
      name: "bare GIT_SSH",
      env: (program) => ({ GIT_SSH: program }),
      identity: null,
      batchModeFlags: 0,
    },
  ];

  test.each(cases)("$name", async (sshCase) => {
    const { env, coreSshCommand, sshVariant, identity, batchModeFlags } = sshCase;
    await withLocalRemote(async ({ root, clone, remote, git, run }) => {
      const ssh = await createSshProgram(root);
      git(clone, ["remote", "set-url", "origin", `ssh://fixture.invalid${remote}`]);
      if (coreSshCommand) git(clone, ["config", "core.sshCommand", coreSshCommand(ssh.program)]);
      if (sshVariant) git(clone, ["config", "ssh.variant", sshVariant]);
      const sshEnv = {
        // The test runner presets GIT_SSH_COMMAND; each case supplies its own.
        GIT_SSH_COMMAND: undefined,
        PATH: `${ssh.directory}${delimiter}${process.env.PATH}`,
        ...env(ssh.program),
      };
      const withSshEnv: RunGitCommand = (args, options) =>
        run(args, { ...options, env: { ...options.env, ...sshEnv } });

      const result = await fetchWorkspaceGitRemotes(clone, { onRefSnapshot() {} }, withSshEnv, {
        remotes: ["origin"],
        env: sshEnv,
      });

      expect(result.failures).toEqual([]);
      const invocation = (await readFile(ssh.log, "utf8")).split("\n")[0];
      expect(invocation.split("BatchMode=yes").length - 1).toBe(batchModeFlags);
      expect(invocation).not.toContain("BatchMode=no");
      expect(/-i (\S+)/.exec(invocation)?.[1] ?? null).toBe(identity);
    });
  });

  test("leaves a PuTTY command alone, which does not take OpenSSH options", async () => {
    await withLocalRemote(async ({ clone, run }) => {
      const overlays: Array<string | undefined> = [];
      const capture: RunGitCommand = (args, options) => {
        if (gitSubcommand(args) === "fetch") overlays.push(options.envOverlay?.GIT_SSH_COMMAND);
        return run(args, options);
      };

      const result = await fetchWorkspaceGitRemotes(clone, { onRefSnapshot() {} }, capture, {
        remotes: ["origin"],
        env: { GIT_SSH_COMMAND: '"C:\\Program Files\\PuTTY\\plink.exe" -batch' },
      });

      expect(result.failures).toEqual([]);
      expect(overlays).toEqual([undefined]);
    });
  });

  test("tells Git not to prompt for credentials and keeps the credential helper", async () => {
    await withLocalRemote(async ({ clone, run }) => {
      const fetches: string[][] = [];
      const capture: RunGitCommand = (args, options) => {
        if (gitSubcommand(args) === "fetch") fetches.push(args);
        return run(args, options);
      };

      await fetchWorkspaceGitRemotes(clone, { onRefSnapshot() {} }, capture, ORIGIN_ONLY);

      expect(fetches[0]?.join(" ")).toContain("-c credential.interactive=false -c core.askPass= ");
      expect(fetches[0]?.join(" ")).not.toContain("credential.helper");
    });
  });
});

function countGitSubcommand(subcommands: readonly (string | undefined)[], target: string): number {
  let count = 0;
  for (const cmd of subcommands) {
    if (cmd === target) count += 1;
  }
  return count;
}

function gitSubcommand(args: readonly string[]): string | undefined {
  let index = 0;
  while (args[index] === "-c") index += 2;
  return args[index];
}

function ignoreSnapshot(): void {}

function failedRemotes(result: { failures: readonly { remote: string }[] }): string[] {
  return result.failures.map((failure) => failure.remote);
}

function changedRefs(result: { changes: readonly { ref: string }[] | null }): string[] {
  return (result.changes ?? []).map((change) => change.ref);
}
