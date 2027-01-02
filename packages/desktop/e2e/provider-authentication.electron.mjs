import fs from "node:fs";
import path from "node:path";
import { expect } from "@playwright/test";
import { DaemonClient } from "../../client/dist/daemon-client.js";
import { WebSocket } from "ws";

export function seedAuthenticationFixtures(paseoHome, rootDir) {
  const configPath = path.join(paseoHome, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  for (const [fixture, id] of [
    ["authentication-source", "authentication-fixture"],
    ["authentication-consumer", "second-consumer"],
  ]) {
    const directory = path.join(paseoHome, fixture);
    fs.cpSync(
      path.join(rootDir, "packages/server/src/server/plugins/test-fixtures", fixture),
      directory,
      { recursive: true },
    );
    config.plugins[id] = { source: "directory", path: directory, enabled: true };
  }
  fs.writeFileSync(configPath, JSON.stringify(config));
}

export async function runAuthenticationRegression({
  page,
  serverId,
  daemonPort,
  url,
  externalOpenLog,
  artifactDir,
}) {
  const client = new DaemonClient({
    url: `ws://127.0.0.1:${daemonPort}/ws`,
    clientId: "desktop-authentication-qa",
    clientType: "cli",
    webSocketFactory: (address, options) => new WebSocket(address, options),
  });
  await client.connect();
  try {
    await client.invokePluginRpc("authentication-fixture", "control", {
      operation: "browser-url",
      url,
    });
    await openProviderAccount(page, serverId);
    await chooseBrowserSignIn(page);
    const previousLaunches = externalOpenLog ? fs.readFileSync(externalOpenLog, "utf8") : null;
    const popups = [];
    page.on("popup", (popup) => popups.push(popup));
    await page
      .getByTestId("provider-detail")
      .getByRole("button", { name: "Browser", exact: true })
      .click();
    try {
      if (externalOpenLog)
        await expect
          .poll(() => fs.readFileSync(externalOpenLog, "utf8"))
          .toBe(`${previousLaunches}${url}\n`);
    } finally {
      fs.writeFileSync(
        path.join(artifactDir, "handoff.json"),
        JSON.stringify({
          externalLaunches: externalOpenLog ? fs.readFileSync(externalOpenLog, "utf8") : null,
          electronPopups: popups.length,
        }),
      );
      await page.screenshot({ path: path.join(artifactDir, "authentication-handoff.png") });
      for (const [index, popup] of popups.entries())
        await popup.screenshot({
          path: path.join(artifactDir, `authentication-popup-${index}.png`),
        });
    }
    expect(popups).toHaveLength(0);
    await page.getByTestId("provider-detail-back").click();
    await openProviderDetails(page);
    await expect(page.getByText("Approve browser sign-in", { exact: true })).toBeVisible();
    await client.invokePluginRpc("authentication-fixture", "control", { operation: "release" });
    await expect(page.getByText("Connected · Browser account", { exact: true })).toBeVisible();
    await expect(page.getByText("Sign-in complete", { exact: true })).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in again", exact: true })).toBeVisible();
    await page.screenshot({ path: path.join(artifactDir, "authentication-connected.png") });
    await page.getByTestId("provider-detail-back").click();
    await page.locator('[data-testid="settings-back-to-workspace"]:visible').click();
    await page.waitForFunction(() => !location.pathname.startsWith("/settings"));
    return { externalUrl: url, electronPopups: popups.length, completed: true };
  } finally {
    await client.close();
  }
}

async function openProviderAccount(page, serverId) {
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  // A lone host starts open. With a second host saved, it can start closed.
  const host = page.getByTestId(`settings-host-${serverId}`);
  await expect(host).toBeEnabled();
  if ((await host.getAttribute("aria-expanded")) === "false") await host.click();
  await page.getByTestId("settings-host-section-providers").click();
  await openProviderDetails(page);
}
async function openProviderDetails(page) {
  await page
    .getByRole("button", { name: "Linked authentication fixture provider details", exact: true })
    .click();
  await expect(page.getByText("Test synthetic source", { exact: true })).toBeVisible();
}
async function chooseBrowserSignIn(page) {
  await page.getByRole("button", { name: /^Sign-in method \(/ }).click();
  await page.getByRole("option", { name: "browser", exact: true }).click();
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByText("Approve browser sign-in", { exact: true })).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Check sign-in status", exact: true }),
  ).toBeVisible();
}
