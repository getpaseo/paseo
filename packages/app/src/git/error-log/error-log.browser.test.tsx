import React, { act, type ReactNode, useEffect } from "react";
import { BottomSheetModalProvider } from "@gorhom/bottom-sheet";
import { PortalHost, PortalProvider } from "@gorhom/portal";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { getStringAsync, setStringAsync } from "expo-clipboard";
import { ToastProvider } from "@/contexts/toast-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { GitOperationError } from "@/git/actions-store";
import { i18n } from "@/i18n/i18next";
import { KeyboardRoot } from "@/keyboard";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { refuseNextWrite } from "../../../test-stubs/expo-clipboard";
import { GitErrorLogHost, useGitErrorToast } from "./index";

const SAFE_AREA = {
  frame: { x: 0, y: 0, width: 1024, height: 768 },
  insets: { top: 0, right: 0, bottom: 0, left: 0 },
};
const OUTPUT = "! [rejected] feature -> feature (stale info)\nerror: failed to push some refs";

beforeEach(async () => {
  vi.stubGlobal("React", React);
  await setStringAsync("");
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

/** Reports one failure, as a Git action does when the host refuses it. */
function Failure({ error }: { error: Error }) {
  const reportError = useGitErrorToast();
  useEffect(() => reportError(error, "Failed to push"), [error, reportError]);
  return null;
}

function AppShell({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <SafeAreaProvider initialMetrics={SAFE_AREA}>
        <ViewportProvider>
          <CoreRegistriesProvider>
            <KeyboardRoot>{children}</KeyboardRoot>
          </CoreRegistriesProvider>
        </ViewportProvider>
      </SafeAreaProvider>
    </I18nextProvider>
  );
}

function Overlays({ children }: { children: ReactNode }) {
  return (
    <ToastProvider>
      <PortalProvider>
        <BottomSheetModalProvider>
          {children}
          <PortalHost name="modal" />
        </BottomSheetModalProvider>
      </PortalProvider>
    </ToastProvider>
  );
}

function reportFailure(error: Error) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <AppShell>
        <Overlays>
          <Failure error={error} />
          <GitErrorLogHost />
        </Overlays>
      </AppShell>,
    );
  });
}

describe("Git error log", () => {
  it("opens Git's output from the error toast and copies it", async () => {
    reportFailure(new GitOperationError("Push rejected.", OUTPUT));
    await expect.element(page.getByText("Push rejected.")).toBeVisible();

    await page.getByRole("button", { name: "View Log" }).click();

    await expect.element(page.getByText("Git output")).toBeVisible();
    await expect.element(page.getByText(/failed to push some refs/)).toBeVisible();
    await page.getByRole("button", { name: "Copy log" }).click();
    await expect.poll(() => getStringAsync()).toBe(OUTPUT);
  });

  it("names the failed action and leaves Git's raw output to the log", async () => {
    reportFailure(
      new GitOperationError(
        `Git command failed: git push origin feature (exit code: 1, signal: none)\n${OUTPUT}`,
        OUTPUT,
      ),
    );

    await expect.element(page.getByRole("alert")).toHaveTextContent(/^Failed to push\s*View Log$/);
    await page.getByRole("button", { name: "View Log" }).click();
    await expect.element(page.getByText(/failed to push some refs/)).toBeVisible();
  });

  it("does not claim a copy the clipboard refused", async () => {
    refuseNextWrite();
    reportFailure(new GitOperationError("Push rejected.", OUTPUT));
    await page.getByRole("button", { name: "View Log" }).click();

    await page.getByRole("button", { name: "Copy log" }).click();

    await expect.element(page.getByText("Couldn't copy the log")).toBeVisible();
  });

  it("offers no log for a failure that printed nothing", async () => {
    reportFailure(new GitOperationError("Unable to determine current branch for push"));

    await expect
      .element(page.getByText("Unable to determine current branch for push"))
      .toBeVisible();
    await expect.element(page.getByRole("button", { name: "View Log" })).not.toBeInTheDocument();
  });
});
