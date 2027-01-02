import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ViewportProvider } from "@/shell-layout/viewport-provider";
import { KeyboardRoot } from "@/keyboard";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import { ToastProvider } from "@/contexts/toast-context";
import { DEFAULT_DESKTOP_SETTINGS } from "@/desktop/settings/desktop-settings";
import { i18n } from "@/i18n/i18next";
import { nextFrames } from "@/test/resize";
import { APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS } from "@/hooks/use-settings/storage";
import { NotificationPermissionNotice } from "./notification-permission-notice";
import { DesktopNotificationsSection } from "./desktop-notifications-section";

function TestNotifications() {
  return (
    <CoreRegistriesProvider>
      <KeyboardRoot>
        <ToastProvider>
          <NotificationPermissionNotice />
          <DesktopNotificationsSection />
        </ToastProvider>
      </KeyboardRoot>
    </CoreRegistriesProvider>
  );
}

it("shows macOS denial and rechecks permission after returning from System Settings", async () => {
  let permission: "denied" | "granted" = "denied";
  const openSettings = vi.fn(async () => {});
  const sendNotification = vi.fn(async () => true);
  window.paseoDesktop = {
    platform: "darwin",
    invoke: async () => DEFAULT_DESKTOP_SETTINGS,
    notification: {
      isSupported: async () => true,
      getPermission: async () => permission,
      openSettings,
      sendNotification,
    },
  };
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const client = new QueryClient();
  client.setQueryData(APP_SETTINGS_QUERY_KEY, DEFAULT_CLIENT_SETTINGS);
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={client}>
          <I18nextProvider i18n={i18n}>
            <SafeAreaProvider>
              <ViewportProvider>
                <TestNotifications />
              </ViewportProvider>
            </SafeAreaProvider>
          </I18nextProvider>
        </QueryClientProvider>,
      );
    });
    const send = page.getByRole("button", { name: "Send", exact: true });
    await expect.element(page.getByRole("button", { name: "Dismiss" })).toBeVisible();
    await nextFrames();
    (page.getByRole("button", { name: "Dismiss" }).element() as HTMLElement).click();
    await expect.element(page.getByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
    await expect.element(page.getByText(/macOS has turned off/)).toBeVisible();
    await expect.element(send).toHaveAttribute("aria-disabled", "true");
    await nextFrames();
    await page.getByRole("button", { name: "Open System Settings" }).click();
    await vi.waitFor(() => expect(openSettings).toHaveBeenCalledTimes(1));
    expect(sendNotification).not.toHaveBeenCalled();
    permission = "granted";
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
    });
    await expect.element(page.getByText("Granted")).toBeVisible();
    await nextFrames();
    await send.click();
    await expect.element(page.getByText("Test notification requested")).toBeVisible();
    expect(sendNotification).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    client.clear();
    container.remove();
    delete window.paseoDesktop;
  }
});
