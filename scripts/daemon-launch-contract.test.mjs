import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const repoRoot = join(import.meta.dirname, "..");

function assertNoDirectWorkerLaunch(label, command) {
  for (const workerEntrypoint of [
    "src/server/index.ts",
    "dist/server/server/index.js",
    "src/server/daemon-worker.ts",
    "dist/server/server/daemon-worker.js",
  ]) {
    assert.ok(
      !command.includes(workerEntrypoint),
      `${label} must not launch ${workerEntrypoint} directly: ${command}`,
    );
  }
}

function assertNoSpawnedWorkerEntrypoint(label, source) {
  assertNoDirectWorkerLaunch(label, source);
  assert.doesNotMatch(
    source,
    /spawn\([^)]*["'`][^"'`]*\.\.\/index\.ts["'`]/s,
    `${label} must not spawn ../index.ts directly`,
  );
}

test("every executable daemon entrypoint enters the supervisor", async () => {
  const [
    serverPackageSource,
    appIsolatedHostDaemon,
    serverConnectionOfferE2e,
    desktopRuntimePaths,
    nixPackage,
    nixModule,
  ] = await Promise.all([
    readFile(join(repoRoot, "packages/server/package.json"), "utf8"),
    readFile(join(repoRoot, "packages/app/e2e/support/helpers/isolated-host-daemon.ts"), "utf8"),
    readFile(
      join(repoRoot, "packages/server/src/server/daemon-e2e/connection-offer.e2e.test.ts"),
      "utf8",
    ),
    readFile(join(repoRoot, "packages/desktop/src/daemon/runtime-paths.ts"), "utf8"),
    readFile(join(repoRoot, "nix/package.nix"), "utf8"),
    readFile(join(repoRoot, "nix/module.nix"), "utf8"),
  ]);

  const serverPackage = JSON.parse(serverPackageSource);
  const startScript = serverPackage.scripts?.start ?? "";
  const devScript = serverPackage.scripts?.dev ?? "";
  const devTsxScript = serverPackage.scripts?.["dev:tsx"] ?? "";

  assert.match(startScript, /dist\/scripts\/supervisor-entrypoint\.js/);
  assertNoDirectWorkerLaunch("server start script", startScript);
  assert.match(devScript, /scripts\/dev-runner\.ts/);
  assertNoDirectWorkerLaunch("server dev script", devScript);
  assert.match(devTsxScript, /scripts\/dev-runner\.ts/);
  assertNoDirectWorkerLaunch("server dev:tsx script", devTsxScript);

  assert.match(
    appIsolatedHostDaemon,
    /spawnTsx\("scripts\/supervisor-entrypoint\.ts", \["--dev"\]/,
  );
  assertNoSpawnedWorkerEntrypoint("app e2e isolated host daemon", appIsolatedHostDaemon);

  assert.match(serverConnectionOfferE2e, /scripts\/supervisor-entrypoint\.ts/);
  assertNoSpawnedWorkerEntrypoint("server daemon e2e process launch", serverConnectionOfferE2e);

  assert.match(desktopRuntimePaths, /"dist", "scripts", "supervisor-entrypoint\.js"/);
  assert.match(desktopRuntimePaths, /"scripts", "supervisor-entrypoint\.ts"/);
  assertNoDirectWorkerLaunch("desktop runtime paths", desktopRuntimePaths);

  assert.match(nixPackage, /dist\/scripts\/supervisor-entrypoint\.js/);
  assertNoDirectWorkerLaunch("Nix package wrapper", nixPackage);
  assert.match(nixPackage, /--set PASEO_NODE_ENV production/);
  assert.doesNotMatch(nixPackage, /--set(-default)?\s+NODE_ENV\b/);
  assert.doesNotMatch(nixModule, /\bNODE_ENV\b\s*=/);
  assert.doesNotMatch(nixModule, /\bPASEO_NODE_ENV\b/);
});

// Runs a command through the dev-home wrapper the same way `npm run cli` does and returns the
// PASEO_HOME it resolved and what it printed to stderr, with only the given variables set.
function resolveDevHome(env) {
  const result = spawnSync(
    "bash",
    [join(repoRoot, "scripts", "dev-home.sh"), "printenv", "PASEO_HOME"],
    { env: { PATH: process.env.PATH, ...env }, encoding: "utf8" },
  );
  assert.equal(result.status, 0, result.stderr);
  return { home: result.stdout.trim(), stderr: result.stderr };
}

async function withScratchDir(run) {
  const root = await mkdtemp(join(tmpdir(), "paseo-dev-home-"));
  try {
    await run(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("dev scripts ignore the PASEO_HOME a Paseo agent inherits from its daemon", async () => {
  await withScratchDir(async (root) => {
    const daemonHome = join(root, "daemon-home");
    const devRoot = join(root, "checkout");
    const { home, stderr } = resolveDevHome({
      HOME: root,
      PASEO_DEV_ROOT: devRoot,
      PASEO_HOME: daemonHome,
      PASEO_AGENT_ID: "agent-1",
    });
    assert.equal(home, join(devRoot, ".dev", "paseo-home"));
    assert.equal(existsSync(daemonHome), false);
    assert.match(stderr, /Ignoring PASEO_HOME inherited from the Paseo agent's daemon/);
  });
});

test("PASEO_DEV_HOME picks the dev home inside and outside a Paseo agent", async () => {
  await withScratchDir(async (root) => {
    const devHome = join(root, "dev-home");
    for (const agentEnv of [{ PASEO_AGENT_ID: "agent-1" }, {}]) {
      const { home, stderr } = resolveDevHome({
        HOME: root,
        PASEO_DEV_ROOT: join(root, "checkout"),
        PASEO_HOME: join(root, "daemon-home"),
        PASEO_DEV_HOME: devHome,
        ...agentEnv,
      });
      assert.equal(home, devHome);
      assert.equal(stderr, "");
      // Like an explicit PASEO_HOME, a chosen home keeps its own config.json.
      assert.equal(existsSync(join(devHome, "config.json")), false);
    }
  });
});

test("dev scripts use an explicit PASEO_HOME outside a Paseo agent", async () => {
  await withScratchDir(async (root) => {
    const explicitHome = join(root, "explicit-home");
    const { home } = resolveDevHome({
      HOME: root,
      PASEO_DEV_ROOT: join(root, "checkout"),
      PASEO_HOME: explicitHome,
    });
    assert.equal(home, explicitHome);
  });
});
