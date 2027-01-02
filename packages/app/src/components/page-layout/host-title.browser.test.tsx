import { PortalProvider } from "@gorhom/portal";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Text } from "react-native";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { UnistylesRuntime } from "react-native-unistyles";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PageLayout } from "@/components/page-layout";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { KeyboardShiftProvider } from "@/keyboard/shift";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { CompactViewportContext } from "@/shell-layout";
import { useSessionStore } from "@/stores/session-store";
import { identityForeground } from "@/styles/identity-colors";

void i18n;

const SERVER_ID = "srv_page_host";
const HOST = { serverId: SERVER_ID, name: "devbox" };
const INSETS = { top: 0, right: 0, bottom: 0, left: 0 };
const BODY = <Text>body</Text>;

let root: Root;
let container: HTMLDivElement;

function renderPage({
  compact = false,
  titlePlacement = "page",
  host = HOST,
}: {
  compact?: boolean;
  titlePlacement?: "page" | "strip";
  host?: typeof HOST;
}) {
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <QueryClientProvider client={new QueryClient()}>
          <SafeAreaInsetsContext.Provider value={INSETS}>
            <CompactViewportContext.Provider value={compact}>
              <KeyboardShiftProvider>
                <PortalProvider>
                  <PageLayout title="Providers" host={host} titlePlacement={titlePlacement}>
                    {BODY}
                  </PageLayout>
                </PortalProvider>
              </KeyboardShiftProvider>
            </CompactViewportContext.Provider>
          </SafeAreaInsetsContext.Provider>
        </QueryClientProvider>
      </CoreRegistriesProvider>,
    ),
  );
}

function hostIcon(testID: string) {
  const glyph = container.querySelector(`[data-testid="${testID}"] [data-icon]`);
  return glyph && { icon: glyph.getAttribute("data-icon"), color: glyph.getAttribute("color") };
}

/** How much of a one-line text does not fit its box. Anything above zero draws an ellipsis. */
function cutOffWidth(text: string) {
  const element = Array.from(container.querySelectorAll("div")).find(
    (node) => node.childElementCount === 0 && node.textContent === text,
  )!;
  const range = document.createRange();
  range.selectNodeContents(element);
  return range.getBoundingClientRect().width - element.getBoundingClientRect().width;
}

function reportMachineKind(machineKind: string) {
  act(() => {
    useSessionStore.getState().initializeSession(SERVER_ID, null);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "devbox",
      version: "0.23.0",
      machineKind,
    });
  });
}

beforeEach(async () => {
  UnistylesRuntime.setTheme("light");
  await getHostRuntimeStore().upsertDirectConnection({
    serverId: SERVER_ID,
    endpoint: "127.0.0.1:1",
    label: HOST.name,
  });
  container = document.createElement("div");
  container.style.cssText = "position:fixed;top:0;left:0;width:800px;height:600px;";
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  await getHostRuntimeStore().removeHost(SERVER_ID);
  useSessionStore.setState({ sessions: {} });
});

describe.each([
  { form: "the page title", props: {}, testID: "title-host-icon" },
  {
    form: "the title strip",
    props: { titlePlacement: "strip" as const },
    testID: "title-host-icon",
  },
  { form: "the phone header", props: { compact: true }, testID: "header-subtitle-icon" },
])("the host icon in $form", ({ props, testID }) => {
  it("leads the host's name", () => {
    renderPage(props);

    expect(hostIcon(testID)?.icon).toBe("Server");
    const icon = container.querySelector(`[data-testid="${testID}"]`)!;
    expect(icon.nextElementSibling?.textContent).toBe("devbox");
  });

  it("follows the machine kind the host reports, then the icon and color chosen for it", async () => {
    renderPage(props);
    reportMachineKind("laptop");
    expect(hostIcon(testID)?.icon).toBe("Laptop");

    await act(async () => {
      await getHostRuntimeStore().setHostIcon(SERVER_ID, "cloud");
      await getHostRuntimeStore().setHostColor(SERVER_ID, "teal");
    });

    expect(hostIcon(testID)).toEqual({
      icon: "Cloud",
      color: identityForeground("teal", "light"),
    });
  });
});

describe.each(["page", "strip"] as const)("a long host name in the %s title", (titlePlacement) => {
  it("gives way before the page's own name loses a letter", () => {
    const name =
      "Build server under the desk in the second-floor office, the one with the loud fans "
        .repeat(2)
        .trim();

    renderPage({ titlePlacement, host: { serverId: SERVER_ID, name } });

    expect(cutOffWidth(name)).toBeGreaterThan(0);
    expect(cutOffWidth("Providers")).toBeLessThanOrEqual(0);
  });
});
