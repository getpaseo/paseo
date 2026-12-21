import { plantUnclosableTerminalProgram } from "../../../../scripts/test-support/unclosable-terminal.mjs";
import { randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  expect,
  test,
  daemonTest as cleanupTest,
  metroTest as isolatedHostTest,
} from "../support/fixtures";
import {
  connectIsolatedHostApp,
  startIsolatedHostDaemon,
} from "../support/helpers/isolated-host-daemon";
import { openAgentRoute } from "../support/helpers/mock-agent";
import {
  modePickerButton,
  openDaemonOverview,
  openModePickerAndSelect,
  restartDaemonInSettings,
  rewriteRecordAsLegacyOpenCode,
  seedIdleChatsForRestart,
  sendPromptAndWaitForIdle,
  expectDaemonRestartComplete,
  expectDaemonRestartFailed,
  readWorkerPid,
  openLongLivedTerminal,
  listTerminalIds,
  suspendDaemonProcess,
  resumeDaemonProcess,
  daemonProcessCanWrite,
  readTerminalProcessIds,
} from "../support/helpers/daemon-lifecycle";

// Page setup takes up to 30 s, then a restart can take DAEMON_RESTART_TIMEOUT_MS to confirm.
test.describe.configure({ timeout: 120_000 });

test("settings restart waits for a replacement worker while retaining the supervisor", async ({
  page,
}, testInfo) => {
  const daemon = await startIsolatedHostDaemon(randomUUID());
  try {
    const supervisor = daemon.getPid();
    const previousWorker = await readWorkerPid(daemon);
    await openDaemonOverview(page, daemon);
    await restartDaemonInSettings(page);
    await expectDaemonRestartComplete(page);
    expect(await readWorkerPid(daemon)).not.toBe(previousWorker);
    expect(daemon.getPid()).toBe(supervisor);
    await page.screenshot({ path: testInfo.outputPath("restart-confirmed.png"), fullPage: true });
  } finally {
    await daemon.close();
  }
});

test("settings restart keeps a terminal", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon(randomUUID());
  try {
    const terminalId = await openLongLivedTerminal(daemon);
    const previousWorker = await readWorkerPid(daemon);
    await openDaemonOverview(page, daemon);
    await restartDaemonInSettings(page);
    await expectDaemonRestartComplete(page);
    expect(await readWorkerPid(daemon)).not.toBe(previousWorker);
    expect(await listTerminalIds(daemon)).toContain(terminalId);
  } finally {
    await daemon.close();
  }
});

test("settings restart and close terminals closes the terminal", async ({ page }) => {
  const daemon = await startIsolatedHostDaemon(randomUUID());
  try {
    await openLongLivedTerminal(daemon);
    const previousWorker = await readWorkerPid(daemon);
    await openDaemonOverview(page, daemon);
    await restartDaemonInSettings(page, { closeTerminals: true });
    await expectDaemonRestartComplete(page);
    expect(await readWorkerPid(daemon)).not.toBe(previousWorker);
    expect(await listTerminalIds(daemon)).toEqual([]);
  } finally {
    await daemon.close();
  }
});

test("settings restart and close terminals shows the processes it could not close", async ({
  page,
}, testInfo) => {
  test.skip(process.platform === "win32", "The unclosable program is a POSIX zombie");
  const daemon = await startIsolatedHostDaemon(randomUUID());
  let program: Awaited<ReturnType<typeof plantUnclosableTerminalProgram>> | null = null;
  try {
    program = await plantUnclosableTerminalProgram(daemon.paseoHome);
    await openDaemonOverview(page, daemon);
    await restartDaemonInSettings(page, { closeTerminals: true });
    await expectDaemonRestartFailed(page, `pid ${program.pid}`);
    await page.screenshot({
      path: testInfo.outputPath("restart-cleanup-failed.png"),
      fullPage: true,
    });
  } finally {
    program?.release();
    await daemon.close();
  }
});

test("settings restart replaces the worker when a provider CLI answers --version slowly", async ({
  page,
}) => {
  test.skip(process.platform === "win32", "The slow provider stub is a POSIX script");
  const daemon = await startIsolatedHostDaemon(randomUUID(), {
    paseoHome: await createHomeWithSlowProvider(1_800),
  });
  try {
    const previousWorker = await readWorkerPid(daemon);
    await openDaemonOverview(page, daemon);
    await restartDaemonInSettings(page);
    await expectDaemonRestartComplete(page);
    expect(await readWorkerPid(daemon)).not.toBe(previousWorker);
  } finally {
    await daemon.close();
  }
});

isolatedHostTest(
  "reopening idle chats after daemon restart shows the mode picker and applies mode switch before next prompt",
  async ({ page }) => {
    const serverId = randomUUID();
    const initialDaemon = await startIsolatedHostDaemon(serverId, { preserveHome: true });
    let restartedDaemon: Awaited<ReturnType<typeof startIsolatedHostDaemon>> | null = null;
    try {
      const fixture = await seedIdleChatsForRestart(initialDaemon);
      await initialDaemon.close();
      await rewriteRecordAsLegacyOpenCode(initialDaemon.paseoHome, fixture.legacyOpenCodeAgentId);

      restartedDaemon = await startIsolatedHostDaemon(serverId, {
        paseoHome: initialDaemon.paseoHome,
      });
      await connectIsolatedHostApp(page, {
        serverId: restartedDaemon.serverId,
        port: restartedDaemon.port,
        label: "Lifecycle host",
      });

      await test.step("legacy idle OpenCode chat displays Plan and Build in the mode picker", async () => {
        await openAgentRoute(page, {
          workspaceId: fixture.workspaceId,
          agentId: fixture.legacyOpenCodeAgentId,
          serverId: restartedDaemon!.serverId,
        });
        await expect(modePickerButton(page, "Plan")).toBeVisible({ timeout: 20_000 });
        await modePickerButton(page, "Plan").click();
        await expect(page.getByRole("option", { name: "Plan", exact: true })).toBeVisible();
        await expect(page.getByRole("option", { name: "Build", exact: true })).toBeVisible();
        await page.keyboard.press("Escape");
      });

      await test.step("persisted idle chat switches mode before the next prompt and keeps it after the turn", async () => {
        await page.getByRole("button", { name: "Idle Mock Chat", exact: true }).click();
        await expect(modePickerButton(page, "Load test")).toBeVisible({ timeout: 20_000 });
        await openModePickerAndSelect(page, "Load test", "Approval test");
        const finalMode = await sendPromptAndWaitForIdle(
          page,
          restartedDaemon!,
          fixture.persistedMockAgentId,
          "confirm switched mode",
        );
        expect(finalMode).toBe("approval-test");
        await expect(modePickerButton(page, "Approval test")).toBeVisible();
      });
    } finally {
      await initialDaemon.close();
      await restartedDaemon?.close();
      await rm(initialDaemon.paseoHome, { recursive: true, force: true });
    }
  },
);

async function createHomeWithSlowProvider(versionDelayMs: number): Promise<string> {
  const paseoHome = await mkdtemp(path.join(tmpdir(), "paseo-e2e-slow-provider-"));
  const provider = path.join(paseoHome, "slow-provider");
  await writeFile(
    provider,
    `#!${process.execPath}\nsetTimeout(() => console.log("provider 1.0.0"), ${versionDelayMs});\n`,
    { mode: 0o700 },
  );
  await writeFile(
    path.join(paseoHome, "config.json"),
    `${JSON.stringify({
      version: 1,
      agents: { providers: { claude: { command: { mode: "replace", argv: [provider] } } } },
    })}\n`,
  );
  return paseoHome;
}

// Cleanup has no renderer demand: drive the same isolated daemon owner directly.
// A stopped worker deterministically outlives the old helper's five-second
// supervisor-only kill and logs into its deleted home when resumed.
cleanupTest(
  "isolated cleanup prevents a stopped worker from recreating its deleted home",
  async () => {
    cleanupTest.skip(process.platform === "win32", "POSIX stopped-process failure injection");
    const daemon = await startIsolatedHostDaemon(randomUUID());
    const workerPid = await readWorkerPid(daemon);
    try {
      suspendDaemonProcess(workerPid);
      await daemon.close();
      resumeDaemonProcess(workerPid);
      await expect.poll(() => daemonProcessCanWrite(workerPid)).toBe(false);
      expect(existsSync(daemon.paseoHome)).toBe(false);
    } finally {
      resumeDaemonProcess(workerPid);
      await daemon.close();
      await rm(daemon.paseoHome, { recursive: true, force: true });
    }
  },
);

cleanupTest(
  "isolated cleanup force-stops a frozen supervisor and its detached terminal writers",
  async () => {
    cleanupTest.skip(process.platform === "win32", "POSIX stopped-process failure injection");
    const daemon = await startIsolatedHostDaemon(randomUUID());
    const supervisorPid = daemon.getPid()!;
    const workerPid = await readWorkerPid(daemon);
    try {
      await openLongLivedTerminal(daemon);
      const terminalProcesses = await readTerminalProcessIds(daemon);
      expect(terminalProcesses.length).toBeGreaterThanOrEqual(2);
      suspendDaemonProcess(supervisorPid);
      await daemon.close();
      const writerStates = await Promise.all(
        [supervisorPid, workerPid, ...terminalProcesses].map(daemonProcessCanWrite),
      );
      expect(writerStates).toEqual(Array(terminalProcesses.length + 2).fill(false));
      expect(existsSync(daemon.paseoHome)).toBe(false);
    } finally {
      resumeDaemonProcess(supervisorPid);
      await daemon.close();
    }
  },
);
