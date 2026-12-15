import { expect } from "@playwright/test";
import {
  test,
  signIn,
  answer,
  control,
  expectConnected,
  disconnect,
  cancel,
  returnToProvider,
  browserHandoff,
  reconnect,
  capture,
  compact,
  blockBrowserActions,
  loseNextAuthenticationReply,
  assertNoStoredChallenges,
  revoke,
  holdNextAnswer,
  configureIndependentProvider,
  unloadSource,
  selectWorkspaceThenReturn,
  workspaceSelection,
  recoveryId,
  copyCode,
  expectProviderReady,
  expectProviderNeedsSignIn,
  injectUnknownAuthActionOnAttempt,
  openLoginOnlyProviderAccount,
} from "../support/helpers/provider-authentication";
import { leaveProviderDetail } from "../support/helpers/settings";

test("provider account completes sequential plain/secret input and refreshes linked models without a manual refresh", async ({
  authentication,
}) => {
  await expectProviderNeedsSignIn(authentication);
  await signIn(authentication, "sequential");
  await expect(authentication.page.getByText("Compare code", { exact: true })).toBeVisible();
  await expect(authentication.page.getByText("SECRET_CODE", { exact: true })).toBeVisible();
  await capture(authentication, "desktop-input");
  await answer(authentication, "Name", "Synthetic account");
  await expect(authentication.page.getByLabel("Key", { exact: true })).toHaveAttribute(
    "type",
    "password",
  );
  await answer(authentication, "Key", "synthetic-secret");
  await expectConnected(authentication, "Synthetic account");
  await expect(
    authentication.page.getByRole("button", { name: "Sign in again", exact: true }),
  ).toBeVisible();
  await expectProviderReady(authentication);
  await assertNoStoredChallenges(authentication);
  await control(authentication, "revoke-fail");
  await revoke(authentication);
  await expect(authentication.page.getByText(/Unable to revoke/)).toBeVisible();
  await expect(
    authentication.page.getByText("Connected · Synthetic account", { exact: true }),
  ).toBeVisible();
  await capture(authentication, "desktop-connected");
  await disconnect(authentication);
  await signIn(authentication, "safe-policy");
  await expect(
    authentication.page.getByText("Team policy forbids API keys.", { exact: true }),
  ).toBeVisible();
  await signIn(authentication, "raw-error");
  await expect(authentication.page.getByText("Sign-in failed", { exact: true })).toBeVisible();
  await expect(authentication.page.getByText("SECRET_RAW_AUTHENTICATION_ERROR")).toHaveCount(0);
});
test("browser-only handoff and reopening/reconnect retain the same attempt and provider selection", async ({
  authentication,
  withWorkspace,
}) => {
  const workspace = await withWorkspace();
  await selectWorkspaceThenReturn(authentication, workspace);
  const selection = await workspaceSelection(authentication);
  await signIn(authentication, "browser");
  const attemptId = await recoveryId(authentication);
  await expect(
    authentication.page.getByRole("button", { name: "Check sign-in status", exact: true }),
  ).toBeVisible();
  await browserHandoff(authentication);
  await returnToProvider(authentication);
  await expect(
    authentication.page.getByText("Approve browser sign-in", { exact: true }),
  ).toBeVisible();
  await reconnect(authentication);
  expect(await recoveryId(authentication)).toBe(attemptId);
  expect(await workspaceSelection(authentication)).toBe(selection);
  await compact(authentication);
  await copyCode(authentication);
  await expect(authentication.page.getByText("SECRET_CODE", { exact: true })).toBeInViewport({
    ratio: 1,
  });
  await capture(authentication, "compact-browser");
  await control(authentication, "release");
  await expectConnected(authentication, "Browser account");
  await expect(
    authentication.page.getByRole("button", { name: "Sign-in method (browser)", exact: true }),
  ).toBeVisible();
  await capture(authentication, "compact-connected");
  await disconnect(authentication);
});
test("explicit cancellation distinguishes cancelled from admitted save too late", async ({
  authentication,
}) => {
  await signIn(authentication, "browser");
  await cancel(authentication);
  await expect(
    authentication.page.getByText("Sign-in cancelled", { exact: true }).first(),
  ).toBeVisible();
  await signIn(authentication, "late");
  await answer(authentication, "Name", "Late account");
  await answer(authentication, "Key", "late-secret");
  await expect(authentication.page.getByText("Finishing...", { exact: true })).toBeVisible();
  await cancel(authentication);
  await expect(authentication.page.getByText(/Cancellation was too late/)).toBeVisible();
  await control(authentication, "release");
  await expectConnected(authentication, "Late account");
});

test("client browser policy failures keep actionable link and clipboard errors visible", async ({
  authentication,
}) => {
  await signIn(authentication, "browser");
  await blockBrowserActions(authentication);
  await authentication.page.getByRole("button", { name: "Browser", exact: true }).click();
  await expect(authentication.page.getByText(/Unable to open link/)).toBeVisible();
  await authentication.page.getByRole("button", { name: "Copy link", exact: true }).click();
  await expect(authentication.page.getByText(/Unable to copy/)).toBeVisible();
  await cancel(authentication);
});
test("lost input acknowledgement reconnects to the same attempt without resubmitting its answer", async ({
  authentication,
}) => {
  await signIn(authentication, "sequential");
  const lost = await loseNextAuthenticationReply(authentication, "input");
  await answer(authentication, "Name", "Recovered account");
  await expect.poll(lost).toBe(true);
  await expect(authentication.page.getByLabel("Key", { exact: true })).toBeVisible();
  await answer(authentication, "Key", "synthetic-secret");
  await expectConnected(authentication, "Recovered account");
});
test("lost cancellation acknowledgement reports unknown and reobserves its actual cancelled result", async ({
  authentication,
}) => {
  await signIn(authentication, "browser");
  const lost = await loseNextAuthenticationReply(authentication, "cancel");
  await cancel(authentication);
  await expect.poll(lost).toBe(true);
  await expect(authentication.page.getByText(/Cancellation outcome is unknown/)).toBeVisible();
  await expect(
    authentication.page.getByText("Sign-in cancelled", { exact: true }).first(),
  ).toBeVisible();
});

test("a retry rejected while a timed-out save still runs preserves recovery until a later explicit retry succeeds", async ({
  authentication,
}) => {
  test.setTimeout(90_000);
  await signIn(authentication, "late");
  await answer(authentication, "Name", "Unknown result account");
  await answer(authentication, "Key", "late-secret");
  await expect(authentication.page.getByText("Finishing...", { exact: true })).toBeVisible();
  await expect(
    authentication.page.getByText(
      "Authentication save timed out; result unknown. Check source status",
      { exact: true },
    ),
  ).toBeVisible({ timeout: 40_000 });
  const failedId = await recoveryId(authentication);
  await authentication.page.getByRole("button", { name: "Retry sign-in", exact: true }).click();
  await expect(
    authentication.page.getByText(/The host is still finishing the previous save/),
  ).toBeVisible();
  await expect(authentication.page.getByText("Sign-in failed", { exact: true })).toBeVisible();
  expect(await recoveryId(authentication)).toBe(failedId);
  await cancel(authentication);
  await expect(authentication.page.getByText(/Cancellation was too late/)).toBeVisible();
  await control(authentication, "release");
  await expect(
    authentication.page.getByText("Connected · Unknown result account", { exact: true }),
  ).toBeVisible();
  await signIn(authentication, "browser");
  await expect(
    authentication.page.getByText("Approve browser sign-in", { exact: true }),
  ).toBeVisible();
  await cancel(authentication);
});

test("stale input in transit cannot answer the replacement prompt", async ({ authentication }) => {
  await signIn(authentication, "fallback");
  const held = await holdNextAnswer(authentication);
  await answer(authentication, "Name", "stale-value");
  await held.pending;
  await control(authentication, "release");
  await expect(authentication.page.getByLabel("Key", { exact: true })).toBeVisible();
  held.release();
  await answer(authentication, "Key", "synthetic-secret");
  await expectConnected(authentication, "Automatic");
});
test("independent effective provider configuration stays available while the source is signed out or unavailable", async ({
  authentication,
}) => {
  await configureIndependentProvider(authentication);
  await expect(authentication.page.getByText("Signed out", { exact: true })).toBeVisible();
  await expect(
    authentication.page.getByText(
      "Provider available with its effective configuration; source sign-in is optional",
      { exact: true },
    ),
  ).toBeVisible();
  await expect(authentication.page.getByText("Configured model", { exact: true })).toBeVisible();
  await unloadSource(authentication);
  await expect(
    authentication.page.getByText("Authentication source unavailable", { exact: true }),
  ).toBeVisible();
  await expect(
    authentication.page.getByRole("button", { name: "Sign in", exact: true }),
  ).toHaveCount(0);
});

test("login-only source renders copy_command, skips unknown action types, and distinguishes env_override", async ({
  authentication,
}) => {
  await injectUnknownAuthActionOnAttempt(authentication.page);
  await leaveProviderDetail(authentication.page);
  await openLoginOnlyProviderAccount(authentication.page);

  await expect(authentication.page.getByText("Signed out", { exact: true })).toBeVisible();
  await signIn(authentication, "Command login");

  // Unknown future action type is skipped cleanly without crashing or showing fallback text.
  await expect(authentication.page.getByText("Should be skipped cleanly")).toHaveCount(0);
  await expect(authentication.page.getByText("Copy CLI command", { exact: true })).toBeVisible();
  await expect(
    authentication.page.getByText("paseo auth login synthetic-login-only --method command"),
  ).toBeVisible();

  await authentication.page.bringToFront();
  await authentication.page.context().grantPermissions(["clipboard-read", "clipboard-write"], {
    origin: new URL(authentication.page.url()).origin,
  });
  await authentication.page.getByRole("button", { name: "Copy command", exact: true }).click();
  await expect(authentication.page.getByText("Copied", { exact: true })).toBeVisible();
  expect(await authentication.page.evaluate(() => navigator.clipboard.readText())).toBe(
    "paseo auth login synthetic-login-only --method command",
  );

  await answer(authentication, "Account label", "Login-only app account");
  await expect(
    authentication.page.getByText("Connected · Login-only app account", { exact: true }),
  ).toBeVisible();

  await control(authentication, "env-override");
  await expect(
    authentication.page.getByText("Connected via SYNTHETIC_DEMO_KEY", { exact: true }),
  ).toBeVisible();
  await expect(
    authentication.page.getByText("Environment override", { exact: true }),
  ).toBeVisible();
  await expect(
    authentication.page.getByText(
      "Clear SYNTHETIC_DEMO_KEY in the host environment to manage sign-in here",
      {
        exact: true,
      },
    ),
  ).toBeVisible();
  await expect(
    authentication.page.getByRole("button", { name: /^(Sign in|Disconnect|Revoke)/ }),
  ).toHaveCount(0);
  await expect(authentication.page.getByRole("button", { name: /^Sign-in method \(/ })).toHaveCount(
    0,
  );
  await expect(authentication.page.getByText("Sign-in complete", { exact: true })).toHaveCount(0);
});
