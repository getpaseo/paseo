import { createServer } from "node:http";
import { cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { test as base, expect, type Page } from "../fixtures";
import { connectDaemonClient } from "./daemon-client-loader";
import { gotoAppShell, openSettings } from "./app";
import { leaveProviderDetail, openProviderDetail, openSettingsHostSection } from "./settings";
import { getServerId } from "./server-id";
import type { CreatedWorkspace } from "./with-workspace";
import { daemonWsRoutePattern } from "./daemon-port";

export interface AuthenticationJourney {
  page: Page;
  client: DaemonClient;
  browserUrl: string;
}
export const test = base.extend<{ authentication: AuthenticationJourney }>({
  authentication: async ({ page }, provide) => {
    const client = await connectDaemonClient<DaemonClient>({ clientIdPrefix: "authentication-qa" });
    const directory = await mkdtemp(path.join(tmpdir(), "paseo-auth-app-"));
    const browserServer = createServer((_request, response) => {
      response.setHeader("Content-Type", "text/html");
      response.end(
        "<!doctype html><title>Synthetic sign-in</title><h1>Synthetic sign-in</h1><p>Compare the code shown in Paseo</p>",
      );
    });
    await new Promise<void>((resolve) => browserServer.listen(0, "127.0.0.1", resolve));
    const address = browserServer.address();
    if (!address || typeof address === "string") throw new Error("Missing browser fixture address");
    const browserUrl = `http://127.0.0.1:${address.port}/SECRET_CHALLENGE`;
    try {
      await client.patchDaemonConfig({ pluginsEnabled: true });
      for (const fixture of ["authentication-source", "authentication-consumer"]) {
        const target = path.join(directory, fixture);
        await cp(
          path.resolve(__dirname, "../../../../server/src/server/plugins/test-fixtures", fixture),
          target,
          { recursive: true },
        );
        await client.installDirectoryPlugin(target);
      }
      await client.invokePluginRpc("authentication-fixture", "control", {
        operation: "browser-url",
        url: browserUrl,
      });
      await page.setViewportSize({ width: 1400, height: 1000 });
      await gotoAppShell(page);
      await openSettings(page);
      await openSettingsHostSection(page, getServerId(), "providers");
      await openProviderAccount(page);
      await provide({ page, client, browserUrl });
    } finally {
      await client.removePlugin("second-consumer").catch(() => undefined);
      await client.removePlugin("authentication-fixture").catch(() => undefined);
      await client.close();
      await new Promise<void>((resolve) => browserServer.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    }
  },
});
export async function openProviderAccount(page: Page) {
  await openProviderDetail(page, "Linked authentication fixture");
  await expectProviderAccount(page);
}
/** A reload restores the provider page from its URL; the account section mounts with it. */
async function expectProviderAccount(page: Page) {
  await expect(page.getByText("Test synthetic source", { exact: true })).toBeVisible();
}
export async function signIn(journey: AuthenticationJourney, method: string) {
  await journey.page.getByRole("button", { name: /^Sign-in method \(/ }).click();
  await journey.page.getByRole("option", { name: method, exact: true }).click();
  await journey.page
    .getByRole("button", { name: /^(Sign in|Sign in again|Retry sign-in)$/ })
    .click();
}
export async function answer(journey: AuthenticationJourney, label: string, value: string) {
  await journey.page.getByLabel(label, { exact: true }).fill(value);
  await journey.page.getByRole("button", { name: "Submit answer", exact: true }).click();
}
export async function control(journey: AuthenticationJourney, operation: string) {
  await journey.client.invokePluginRpc("authentication-fixture", "control", { operation });
}
export async function expectConnected(journey: AuthenticationJourney, name: string) {
  await expect(journey.page.getByText(`Connected · ${name}`, { exact: true })).toBeVisible();
  await expect(journey.page.getByText("Sign-in complete", { exact: true })).toBeVisible();
  // Model content came from the linked provider's normal invalidation/observation.
  await expect(journey.page.getByText(name, { exact: true }).first()).toBeVisible();
}
export async function disconnect(journey: AuthenticationJourney) {
  journey.page.once("dialog", (dialog) => {
    void dialog.accept();
  });
  await journey.page.getByRole("button", { name: "Disconnect", exact: true }).click();
  await expect(journey.page.getByText("Signed out", { exact: true })).toBeVisible();
  await expectProviderNeedsSignIn(journey);
}
export async function cancel(journey: AuthenticationJourney) {
  await journey.page.getByRole("button", { name: "Cancel sign-in", exact: true }).click();
}
export async function returnToProvider(journey: AuthenticationJourney) {
  await leaveProviderDetail(journey.page);
  await openProviderAccount(journey.page);
}
export async function browserHandoff(journey: AuthenticationJourney) {
  const popup = journey.page.waitForEvent("popup");
  await journey.page.getByRole("button", { name: "Browser", exact: true }).click();
  const browser = await popup;
  await expect.poll(() => browser.url()).toBe(journey.browserUrl);
  await browser.close();
}
export async function reconnect(journey: AuthenticationJourney) {
  // Reload reconstructs the public client/observations from persisted IDs. No start RPC.
  const before = journey.page.url();
  await journey.page.reload();
  await expect(journey.page).toHaveURL(before);
  await expectProviderAccount(journey.page);
  await expect(journey.page.getByText("Approve browser sign-in", { exact: true })).toBeVisible();
}
export async function capture(journey: AuthenticationJourney, name: string) {
  await expect(journey.page.getByText("Test synthetic source", { exact: true })).toBeInViewport({
    ratio: 1,
  });
  await expect(async () => {
    await journey.page.screenshot({
      path: path.join(tmpdir(), `plugin-auth-app-${name}.png`),
      animations: "disabled",
    });
  }).toPass({ timeout: 5000 });
}
export async function compact(journey: AuthenticationJourney) {
  await journey.page.setViewportSize({ width: 390, height: 844 });
  await expect(journey.page.getByText("Test synthetic source", { exact: true })).toBeVisible();
}

export async function blockBrowserActions(journey: AuthenticationJourney) {
  const url = journey.page.url();
  await journey.page.route(url, async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      headers: {
        ...response.headers(),
        "content-security-policy":
          "sandbox allow-scripts allow-same-origin allow-forms allow-modals",
        "permissions-policy": "clipboard-write=()",
      },
    });
  });
  await journey.page.reload();
  await expectProviderAccount(journey.page);
}
export async function loseNextAuthenticationReply(
  journey: AuthenticationJourney,
  operation: "input" | "cancel",
) {
  let lost = false;
  await journey.page.routeWebSocket(daemonWsRoutePattern(), (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      if (!lost && message.toString().includes(`"authentication.${operation}.response"`)) {
        lost = true;
        socket.close();
        server.close();
        return;
      }
      socket.send(message);
    });
  });
  await journey.page.reload();
  await expectProviderAccount(journey.page);
  return () => lost;
}
async function storedReceipts(journey: AuthenticationJourney) {
  const stored = await journey.page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith("@paseo:authentication-attempt:"))
      .map((key) => localStorage.getItem(key)),
  );
  for (const raw of stored)
    expect(raw).not.toMatch(/SECRET_CHALLENGE|SECRET_CODE|synthetic-secret|late-secret/);
  return stored as string[];
}
/** While an attempt is active, the only thing kept for recovery is its ID and submitted prompt ID. */
export async function assertStoredReceiptHoldsOnlyIds(journey: AuthenticationJourney) {
  const stored = await storedReceipts(journey);
  expect(stored).toHaveLength(1);
  const receipt = JSON.parse(stored[0]) as Record<string, unknown>;
  expect(Object.keys(receipt).sort()).toEqual(["id", "submittedPrompt"]);
  expect(typeof receipt.id).toBe("string");
  expect(receipt.submittedPrompt === null || typeof receipt.submittedPrompt === "string").toBe(
    true,
  );
}
/** Observing a completed sign-in retires its receipt, so reopening settings has nothing to recover. */
export async function assertReceiptRetired(journey: AuthenticationJourney) {
  await expect.poll(() => storedReceipts(journey), { timeout: 10_000 }).toEqual([]);
}
export async function revoke(journey: AuthenticationJourney) {
  journey.page.once("dialog", (dialog) => {
    void dialog.accept();
  });
  await journey.page.getByRole("button", { name: "Revoke", exact: true }).click();
}

export async function holdNextAnswer(journey: AuthenticationJourney) {
  let held: (() => void) | undefined;
  let entered!: () => void;
  const pending = new Promise<void>((resolve) => {
    entered = resolve;
  });
  await journey.page.routeWebSocket(daemonWsRoutePattern(), (socket) => {
    const server = socket.connectToServer();
    socket.onMessage((message) => {
      if (!held && message.toString().includes('"authentication.input.request"')) {
        held = () => server.send(message);
        entered();
        return;
      }
      server.send(message);
    });
  });
  await journey.page.reload();
  await expectProviderAccount(journey.page);
  return { pending, release: () => held?.() };
}
export async function configureIndependentProvider(journey: AuthenticationJourney) {
  await journey.client.patchDaemonConfig({
    providers: { "linked-auth-fixture": { env: { SYNTHETIC_AUTH_OVERRIDE: "1" } } },
  });
}
export async function unloadSource(journey: AuthenticationJourney) {
  await journey.client.removePlugin("authentication-fixture");
}

export async function selectWorkspaceThenReturn(
  journey: AuthenticationJourney,
  workspace: CreatedWorkspace,
) {
  await workspace.navigateTo();
  await expect.poll(() => workspaceSelection(journey)).toContain(workspace.workspaceId);
  await openSettings(journey.page);
  await openSettingsHostSection(journey.page, getServerId(), "providers");
  await openProviderAccount(journey.page);
}
export async function workspaceSelection(journey: AuthenticationJourney) {
  return journey.page.evaluate(() => localStorage.getItem("paseo:last-workspace-route-selection"));
}
export async function recoveryId(journey: AuthenticationJourney) {
  return journey.page.evaluate(() => {
    const key = Object.keys(localStorage).find((candidate) =>
      candidate.startsWith("@paseo:authentication-attempt:"),
    );
    return key ? (JSON.parse(localStorage.getItem(key)!).id as string) : null;
  });
}

export async function copyCode(journey: AuthenticationJourney) {
  await journey.page.bringToFront();
  await journey.page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(journey.page.url()).origin,
  });
  await journey.page.getByRole("button", { name: "Copy code", exact: true }).click();
  await expect(journey.page.getByText("Copied", { exact: true })).toBeVisible();
  expect(await journey.page.evaluate(() => navigator.clipboard.readText())).toBe("SECRET_CODE");
}

export async function expectProviderNeedsSignIn(journey: AuthenticationJourney) {
  await expect(journey.page.getByTestId("provider-error")).toContainText(
    "Sign in to the synthetic source",
  );
}
/** The page's provider error ("Sign in to the synthetic source") clears once the source links. */
export async function expectProviderReady(journey: AuthenticationJourney) {
  await expect(journey.page.getByTestId("provider-error")).toHaveCount(0);
}

export async function openLoginOnlyProviderAccount(page: Page) {
  await leaveProviderDetail(page);
  await openProviderDetail(page, "Linked login-only fixture");
  await expect(page.getByText("Test login-only source", { exact: true })).toBeVisible();
}

export async function copyCommand(
  journey: AuthenticationJourney,
  label: string,
  expectedCommand: string,
) {
  await expect(journey.page.getByText(label, { exact: true })).toBeVisible();
  await expect(journey.page.getByText(expectedCommand)).toBeVisible();
  await journey.page.bringToFront();
  await journey.page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(journey.page.url()).origin,
  });
  await journey.page.getByRole("button", { name: "Copy command", exact: true }).click();
  await expect(journey.page.getByText("Copied", { exact: true })).toBeVisible();
  expect(await journey.page.evaluate(() => navigator.clipboard.readText())).toBe(expectedCommand);
}

export async function expectSignedOut(journey: AuthenticationJourney) {
  await expect(journey.page.getByText("Signed out", { exact: true })).toBeVisible();
}

export async function expectUnknownActionSkipped(journey: AuthenticationJourney, title: string) {
  await expect(journey.page.getByText(title)).toHaveCount(0);
}

export async function expectLoginOnlyConnected(journey: AuthenticationJourney, name: string) {
  await expect(journey.page.getByText(`Connected · ${name}`, { exact: true })).toBeVisible();
}

async function expectEnvOverrideState(
  journey: AuthenticationJourney,
  expectedHeading: string,
  expectedHint: string,
) {
  await expect(journey.page.getByText(expectedHeading, { exact: true })).toBeVisible();
  await expect(journey.page.getByText("Environment override", { exact: true })).toBeVisible();
  await expect(journey.page.getByText(expectedHint, { exact: true })).toBeVisible();
  await expect(
    journey.page.getByRole("button", { name: /^(Sign in|Disconnect|Revoke)/ }),
  ).toHaveCount(0);
  await expect(journey.page.getByRole("button", { name: /^Sign-in method \(/ })).toHaveCount(0);
  await expect(journey.page.getByText("Sign-in complete", { exact: true })).toHaveCount(0);
}

export async function expectEnvOverride(journey: AuthenticationJourney, envKey: string) {
  await expectEnvOverrideState(
    journey,
    `Connected via ${envKey}`,
    `Clear ${envKey} in the host environment to manage sign-in here`,
  );
}

export async function expectEnvOverrideWithoutKey(journey: AuthenticationJourney) {
  await expectEnvOverrideState(
    journey,
    "Connected via environment variable",
    "Clear this variable in the host environment to manage sign-in here",
  );
}

export async function injectUnknownAuthActionOnAttempt(page: Page) {
  const inject = (raw: string) => {
    try {
      const parsed = JSON.parse(raw) as {
        type?: string;
        message?: {
          type?: string;
          payload?: { attempt?: { step?: { actions?: unknown[] } } };
        };
      };
      if (parsed.type !== "session" || !parsed.message) return raw;
      const msgType = parsed.message.type;
      if (
        msgType !== "authentication.attempt.update" &&
        msgType !== "authentication.observe_attempt.response"
      ) {
        return raw;
      }
      const actions = parsed.message.payload?.attempt?.step?.actions;
      if (Array.isArray(actions)) {
        actions.push({ type: "future_action_v99", title: "Should be skipped cleanly" });
        return JSON.stringify(parsed);
      }
      return raw;
    } catch {
      return raw;
    }
  };

  await page.routeWebSocket(daemonWsRoutePattern(), (socket) => {
    const server = socket.connectToServer();
    server.onMessage((message) => {
      if (typeof message === "string") {
        socket.send(inject(message));
        return;
      }
      socket.send(message);
    });
    socket.onMessage((message) => {
      server.send(message);
    });
  });
  await page.reload();
  await expectProviderAccount(page);
}
