import { randomUUID } from "node:crypto";
import { test as base, expect, type Page, type TestInfo } from "@playwright/test";
import { hideDeveloperToasts } from "./developer-ui.mjs";
import { DEV_METRO_SETUP_TIMEOUT_MS, startMetroServer } from "./global-setup";
import { startOutdatedDaemon, type OutdatedDaemon } from "./helpers/daemon-update";
import { blockDeveloperDaemon } from "./helpers/developer-daemon";
import { startE2EWorker } from "./helpers/e2e-worker";
import { getE2EDaemonPort } from "./helpers/daemon-port";
import { buildCreateAgentPreferences, buildSeededHost } from "./helpers/daemon-registry";
import { startIsolatedHostDaemon, type IsolatedHostDaemon } from "./helpers/isolated-host-daemon";
import {
  createProjectPickerFixture,
  removeProjectPickerFixture,
  type ProjectPickerFixture,
} from "./helpers/project-picker-fixture";
import { connectSeedClient, type SeedDaemonClient } from "./helpers/seed-client";
import { createWithWorkspace, type WithWorkspace } from "./helpers/with-workspace";

const EXTRA_HOSTS_KEY = "@paseo:e2e-extra-hosts";

interface TrackedProjectPickerFixture extends ProjectPickerFixture {
  rememberProjectId: (projectId: string) => void;
}

// Test setup is wired through an `auto: true` fixture rather than `test.beforeEach`.
// `test.beforeEach` declared at the top level of a non-test fixture file is unreliable
// across spec-file boundaries — Playwright sometimes skips it for the first test of a
// subsequent spec when multiple specs run in the same worker. Auto fixtures run
// reliably for every test that uses this `test` object.
const metroTest = base.extend({
  baseURL: async ({}, provide) => {
    const metroPort = process.env.E2E_METRO_PORT;
    if (!metroPort) {
      throw new Error("E2E_METRO_PORT not set - globalSetup must run first");
    }
    await provide(`http://localhost:${metroPort}`);
  },
});

const daemonTest = metroTest.extend<
  { projectOwnership: void },
  {
    e2eDaemonConfig: Record<string, unknown> | undefined;
    e2eDaemonEnvironment: Record<string, string>;
    e2eForkProviders: string[];
    e2eInjectPaseoTools: boolean;
    e2eWorker: void;
    e2eWorkerClient: SeedDaemonClient;
  }
>({
  e2eForkProviders: [[], { scope: "worker", option: true }],
  e2eInjectPaseoTools: [false, { scope: "worker", option: true }],
  e2eDaemonConfig: [undefined, { scope: "worker", option: true }],
  e2eDaemonEnvironment: [{}, { scope: "worker", option: true }],
  e2eWorker: [
    async (
      { e2eDaemonConfig, e2eDaemonEnvironment, e2eForkProviders, e2eInjectPaseoTools },
      provide,
      workerInfo,
    ) => {
      const worker = await startE2EWorker(workerInfo.workerIndex, {
        daemonConfig: e2eDaemonConfig,
        environment: e2eDaemonEnvironment,
        forkProviders: e2eForkProviders,
        injectPaseoTools: e2eInjectPaseoTools,
        isolateHome: workerInfo.project.name !== "real-provider",
      });
      try {
        await provide();
      } finally {
        await worker.close();
      }
    },
    { scope: "worker", auto: true },
  ],
  e2eWorkerClient: [
    async ({ e2eWorker }, provide) => {
      void e2eWorker;
      const client = await connectSeedClient();
      try {
        await provide(client);
      } finally {
        await client.close().catch(() => undefined);
      }
    },
    { scope: "worker" },
  ],
  projectOwnership: [
    async ({ e2eWorkerClient }, provide, testInfo) => {
      const before = new Set(
        (await e2eWorkerClient.fetchWorkspaces()).entries.map((workspace) => workspace.projectId),
      );

      await provide();

      const leaked = [
        ...new Set(
          (await e2eWorkerClient.fetchWorkspaces()).entries.map((workspace) => workspace.projectId),
        ),
      ].filter((projectId) => !before.has(projectId));
      for (const projectId of leaked) {
        await e2eWorkerClient.removeProject(projectId).catch(() => undefined);
      }
      if (leaked.length > 0) {
        const message = `Test leaked daemon project records: ${leaked.join(", ")}`;
        if (testInfo.status === testInfo.expectedStatus) throw new Error(message);
        await testInfo.attach("project-leaks", { body: message, contentType: "text/plain" });
      }
    },
    { auto: true },
  ],
});

async function installPaseoBrowserSetup(
  page: Page,
  testInfo: TestInfo,
  options: {
    daemonPort: string;
    serverId: string | undefined;
    onboardingCompleted: boolean;
    seedDefaultHost: boolean;
  },
  provide: () => Promise<void>,
): Promise<void> {
  const metroPort = process.env.E2E_METRO_PORT;
  if (!metroPort) {
    throw new Error(
      "E2E_METRO_PORT is not set. Ensure Playwright `globalSetup` starts Metro and exports E2E_METRO_PORT.",
    );
  }

  // Hard guardrail: never allow tests to hit the developer's default daemon.
  // This blocks both HTTP and WS attempts to :6767 (before any navigation).
  await blockDeveloperDaemon(page);

  await hideDeveloperToasts(page);

  const entries: string[] = [];

  page.on("console", (message) => {
    entries.push(`[console:${message.type()}] ${message.text()}`);
  });

  page.on("pageerror", (error) => {
    entries.push(`[pageerror] ${error.message}`);
  });

  if (options.seedDefaultHost) {
    const nowIso = new Date().toISOString();
    const seedNonce = Math.random().toString(36).slice(2);
    if (!options.serverId) {
      throw new Error(
        "E2E_SERVER_ID is not set - expected from the Playwright worker or isolated host fixture.",
      );
    }
    const testDaemon = buildSeededHost({
      serverId: options.serverId,
      endpoint: `127.0.0.1:${options.daemonPort}`,
      nowIso,
    });
    const createAgentPreferences = buildCreateAgentPreferences();

    await page.addInitScript(
      ({ daemon, preferences, seedNonce: nonce, extraHostsKey, onboardingCompleted }) => {
        // `addInitScript` runs on every navigation (including reloads). Some tests intentionally
        // override storage and reload; they can opt out of seeding for the *next* navigation by
        // setting this flag before the reload.
        const disableOnceKey = "@paseo:e2e-disable-default-seed-once";
        const disableValue = localStorage.getItem(disableOnceKey);
        if (disableValue) {
          localStorage.removeItem(disableOnceKey);
          if (disableValue === nonce) {
            return;
          }
        }

        localStorage.setItem("@paseo:e2e", "1");
        localStorage.setItem("@paseo:e2e-seed-nonce", nonce);

        const rawExtraHosts = localStorage.getItem(extraHostsKey);
        const extraHosts = rawExtraHosts ? JSON.parse(rawExtraHosts) : [];

        // Hard-reset anything that could point to a developer's real daemon.
        localStorage.setItem("@paseo:daemon-registry", JSON.stringify([daemon, ...extraHosts]));
        localStorage.removeItem("@paseo:settings");
        localStorage.setItem("@paseo:create-agent-preferences", JSON.stringify(preferences));
        // New installs collapse finished turns; specs assert on the rows inside them, so they
        // start from the full chat unless they seed their own settings.
        if (!localStorage.getItem("@paseo:app-settings")) {
          localStorage.setItem("@paseo:app-settings", JSON.stringify({ chatDisplay: "full" }));
        }
        // The shared daemon often has no projects, which would open first-run setup over the app.
        if (onboardingCompleted && !localStorage.getItem("@paseo:onboarding")) {
          localStorage.setItem(
            "@paseo:onboarding",
            JSON.stringify({ completedAt: new Date(0).toISOString() }),
          );
        }
      },
      {
        daemon: testDaemon,
        preferences: createAgentPreferences,
        seedNonce,
        extraHostsKey: EXTRA_HOSTS_KEY,
        onboardingCompleted: options.onboardingCompleted,
      },
    );
  }

  await provide();

  if (entries.length > 0 && testInfo.status !== testInfo.expectedStatus) {
    await testInfo.attach("browser-console", {
      body: entries.join("\n"),
      contentType: "text/plain",
    });
  }
}

const test = daemonTest.extend<{
  /** Specs start past first-run setup; onboarding specs opt out to see a fresh install. */
  e2eOnboardingCompleted: boolean;
  /** Seed the worker daemon and default app storage; fresh-install specs can opt out without changing worker fixtures. */
  e2eSeedDefaultHost: boolean;
  paseoE2ESetup: void;
  outdatedDaemon: OutdatedDaemon;
  desktopManagedOutdatedDaemon: OutdatedDaemon;
  relayConfigOutdatedDaemon: OutdatedDaemon;
  projectPickerFixture: TrackedProjectPickerFixture;
  withWorkspace: WithWorkspace;
  /** Runs after the test, newest first. Register as each resource is acquired. */
  onCleanup: (cleanup: () => Promise<unknown>) => void;
}>({
  e2eOnboardingCompleted: [true, { option: true }],
  e2eSeedDefaultHost: [true, { option: true }],
  paseoE2ESetup: [
    async ({ page, e2eOnboardingCompleted, e2eSeedDefaultHost }, provide, testInfo) => {
      await installPaseoBrowserSetup(
        page,
        testInfo,
        {
          daemonPort: String(getE2EDaemonPort()),
          serverId: process.env.E2E_SERVER_ID,
          onboardingCompleted: e2eOnboardingCompleted,
          seedDefaultHost: e2eSeedDefaultHost,
        },
        provide,
      );
    },
    { auto: true },
  ],
  outdatedDaemon: async ({}, provide) => {
    const daemon = await startOutdatedDaemon();
    await provide(daemon);
    await daemon.close();
  },
  desktopManagedOutdatedDaemon: async ({}, provide) => {
    const daemon = await startOutdatedDaemon({ desktopManaged: true });
    await provide(daemon);
    await daemon.close();
  },
  relayConfigOutdatedDaemon: async ({}, provide) => {
    const daemon = await startOutdatedDaemon({
      daemonStatusRpcCapability: false,
      relayConfigCapability: false,
    });
    await provide(daemon);
    await daemon.close();
  },
  projectPickerFixture: async ({}, provide) => {
    const resource = await createProjectPickerFixture();
    const { fixture } = resource;
    let projectId: string | null = null;
    try {
      await provide({
        ...fixture,
        rememberProjectId: (openedProjectId) => {
          projectId = openedProjectId;
        },
      });
    } finally {
      try {
        const client = await connectSeedClient();
        try {
          await removeProjectPickerFixture(client, fixture, projectId);
        } finally {
          await client.close();
        }
      } finally {
        await resource.removeDirectory();
      }
    }
  },
  withWorkspace: async ({ page }, provide) => {
    const handle = createWithWorkspace(page);
    await provide(handle.withWorkspace);
    await handle.cleanup();
  },
  onCleanup: async ({}, provide) => {
    const cleanups: Array<() => Promise<unknown>> = [];
    await provide((cleanup) => cleanups.unshift(cleanup));
    const errors: unknown[] = [];
    for (const cleanup of cleanups) {
      await cleanup().catch((error: unknown) => errors.push(error));
    }
    if (errors.length > 0) {
      throw new AggregateError(errors, "Test cleanup failed");
    }
  },
});

export interface DevMetroLease {
  port: string;
  origin: string;
  release(): Promise<void>;
}

/**
 * Returns a Metro dev-server port for specs that require a live Metro development bundle
 * (such as module evaluation recording or ad-hoc fixture entrypoints). Reuses the harness
 * Metro server when active, or starts an isolated Metro server on demand when the harness
 * serves a pre-built static web export.
 */
async function acquireDevMetroPort(options?: {
  warm?: boolean;
  includeLazyChunks?: boolean;
}): Promise<DevMetroLease> {
  if (!process.env.E2E_WEB_DIST_DIR?.trim()) {
    const port = process.env.E2E_METRO_PORT;
    if (!port) {
      throw new Error("E2E_METRO_PORT not set - globalSetup must run first");
    }
    return {
      port,
      origin: `http://localhost:${port}`,
      release: async () => undefined,
    };
  }
  const metro = await startMetroServer(options);
  const port = String(metro.port);
  return {
    port,
    origin: `http://localhost:${port}`,
    release: () => metro.close(),
  };
}

async function provideDevMetroOrigin(provide: (origin: string) => Promise<void>): Promise<void> {
  const lease = await acquireDevMetroPort({ warm: true, includeLazyChunks: false });
  try {
    await provide(lease.origin);
  } finally {
    await lease.release();
  }
}

const devBundleTest = test.extend<object, { devMetroOrigin: string }>({
  devMetroOrigin: [
    async ({}, provide) => {
      await provideDevMetroOrigin(provide);
    },
    { scope: "worker", timeout: DEV_METRO_SETUP_TIMEOUT_MS },
  ],
  e2eDaemonEnvironment: [
    async ({ devMetroOrigin }, provide) => {
      await provide(
        process.env.E2E_WEB_DIST_DIR?.trim() ? { PASEO_CORS_ORIGINS: devMetroOrigin } : {},
      );
    },
    { scope: "worker" },
  ],
  baseURL: async ({ devMetroOrigin }, provide) => {
    await provide(devMetroOrigin);
  },
});

/** Variant of `test` that owns a clean per-test isolated daemon instead of sharing the worker daemon. */
const isolatedHostTest = metroTest.extend<{
  e2eOnboardingCompleted: boolean;
  e2eSeedDefaultHost: boolean;
  e2eIsolatedHostEnvironment: Record<string, string | undefined>;
  isolatedHost: IsolatedHostDaemon;
  paseoE2ESetup: void;
}>({
  e2eOnboardingCompleted: [true, { option: true }],
  e2eSeedDefaultHost: [true, { option: true }],
  e2eIsolatedHostEnvironment: [{}, { option: true }],
  isolatedHost: async ({ e2eIsolatedHostEnvironment }, provide) => {
    const previousPort = process.env.E2E_DAEMON_PORT;
    const previousServerId = process.env.E2E_SERVER_ID;
    const previousHome = process.env.E2E_PASEO_HOME;
    const previousDaemonHome = process.env.E2E_DAEMON_HOME;
    const daemon = await startIsolatedHostDaemon(`srv_isolated_${randomUUID()}`, {
      environment: e2eIsolatedHostEnvironment,
    });
    process.env.E2E_DAEMON_PORT = String(daemon.port);
    process.env.E2E_SERVER_ID = daemon.serverId;
    process.env.E2E_PASEO_HOME = daemon.paseoHome;
    process.env.E2E_DAEMON_HOME = daemon.home;
    try {
      await provide(daemon);
    } finally {
      if (previousPort === undefined) delete process.env.E2E_DAEMON_PORT;
      else process.env.E2E_DAEMON_PORT = previousPort;
      if (previousServerId === undefined) delete process.env.E2E_SERVER_ID;
      else process.env.E2E_SERVER_ID = previousServerId;
      if (previousHome === undefined) delete process.env.E2E_PASEO_HOME;
      else process.env.E2E_PASEO_HOME = previousHome;
      if (previousDaemonHome === undefined) delete process.env.E2E_DAEMON_HOME;
      else process.env.E2E_DAEMON_HOME = previousDaemonHome;
      await daemon.close();
    }
  },
  paseoE2ESetup: [
    async (
      { page, isolatedHost, e2eOnboardingCompleted, e2eSeedDefaultHost },
      provide,
      testInfo,
    ) => {
      await installPaseoBrowserSetup(
        page,
        testInfo,
        {
          daemonPort: String(isolatedHost.port),
          serverId: isolatedHost.serverId,
          onboardingCompleted: e2eOnboardingCompleted,
          seedDefaultHost: e2eSeedDefaultHost,
        },
        provide,
      );
    },
    { auto: true },
  ],
});

export {
  acquireDevMetroPort,
  daemonTest,
  devBundleTest,
  isolatedHostTest,
  test,
  metroTest,
  expect,
  type Page,
};
