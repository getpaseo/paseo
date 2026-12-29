import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { configureDevHome, resolveDevDaemonEndpoint, workspaceServiceEnv } from "./dev-home.mjs";

async function inTempDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "dev-home-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const readConfig = (home) => JSON.parse(readFileSync(join(home, "config.json"), "utf8"));

test("dev state lives in the checkout and points its daemon at the dev address", async () => {
  await inTempDir(async (root) => {
    const env = { PASEO_DEV_ROOT: root, PASEO_LISTEN: "127.0.0.1:6768" };
    await configureDevHome(env);

    assert.equal(env.PASEO_HOME, join(root, ".dev", "paseo-home"));
    assert.deepEqual(readConfig(env.PASEO_HOME), {
      version: 1,
      daemon: { listen: "127.0.0.1:6768", cors: { allowedOrigins: ["*"] } },
    });
  });
});

test("a blank PASEO_HOME counts as unset", async () => {
  for (const blank of ["", "   "]) {
    await inTempDir(async (root) => {
      const env = { PASEO_DEV_ROOT: root, PASEO_HOME: blank };
      await configureDevHome(env);

      assert.equal(env.PASEO_HOME, join(root, ".dev", "paseo-home"));
    });
  }
});

test("a home the caller chose keeps its own config", async () => {
  await inTempDir(async (home) => {
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, "config.json"), '{"version":1,"daemon":{"listen":"127.0.0.1:6767"}}');
    await configureDevHome({ PASEO_HOME: home, PASEO_LISTEN: "127.0.0.1:6768" });

    assert.deepEqual(readConfig(home), { version: 1, daemon: { listen: "127.0.0.1:6767" } });
  });
});

test("clients reach a wildcard or loopback daemon through localhost", () => {
  assert.equal(resolveDevDaemonEndpoint({ PASEO_LISTEN: "0.0.0.0:7001" }), "localhost:7001");
  assert.equal(resolveDevDaemonEndpoint({ PASEO_LISTEN: "127.0.0.1:7002" }), "localhost:7002");
  assert.equal(resolveDevDaemonEndpoint({ PASEO_LISTEN: "10.0.0.5:7003" }), "10.0.0.5:7003");
  assert.equal(
    resolveDevDaemonEndpoint({ PASEO_DEV_DAEMON_ENDPOINT: "example.test:1" }),
    "example.test:1",
  );
});

const managedHome = (root) => ({
  PASEO_DEV_MANAGED_HOME: "1",
  PASEO_DEV_ROOT: root,
  PASEO_HOME: join(root, ".dev", "paseo-home"),
});

test("workspace services keep dev state in their worktree and use the ports Paseo assigned", () => {
  const daemon = { PASEO_WORKTREE_PATH: "/worktree", PASEO_PORT: "7100" };
  assert.deepEqual(workspaceServiceEnv("daemon", daemon, "/elsewhere"), {
    ...managedHome("/worktree"),
    PASEO_SKIP_DEV_SERVER_BUILD: "1",
    PASEO_LISTEN: "0.0.0.0:7100",
  });

  const app = {
    PASEO_WORKTREE_PATH: "/worktree",
    PASEO_SERVICE_DAEMON_PORT: "7100",
    PASEO_PORT: "7200",
  };
  assert.deepEqual(workspaceServiceEnv("app", app, "/elsewhere"), {
    ...managedHome("/worktree"),
    PASEO_LISTEN: "0.0.0.0:7100",
    PASEO_DEV_DAEMON_ENDPOINT: "localhost:7100",
    EXPO_PORT: "7200",
  });
});

test("a workspace service without Paseo's variables uses its directory and the default dev ports", () => {
  assert.deepEqual(workspaceServiceEnv("daemon", {}, "/checkout"), {
    ...managedHome("/checkout"),
    PASEO_SKIP_DEV_SERVER_BUILD: "1",
    PASEO_LISTEN: "0.0.0.0:6768",
  });
  assert.deepEqual(workspaceServiceEnv("desktop", {}, "/checkout"), {
    ...managedHome("/checkout"),
    PASEO_LISTEN: "0.0.0.0:6768",
    PASEO_DEV_DAEMON_ENDPOINT: "localhost:6768",
    EXPO_PORT: "",
  });
});
