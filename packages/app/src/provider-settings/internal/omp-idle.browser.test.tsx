import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { within } from "@testing-library/dom";
import { expect, test, vi } from "vitest";
import { userEvent } from "vitest/browser";
import { i18n } from "@/i18n/i18next";
import { ProviderDetail } from "./provider-detail";

const host = vi.hoisted(() => ({ supported: true, patch: vi.fn() }));
vi.mock("@/hooks/use-daemon-config", () => ({
  useDaemonConfig: () => {
    const [providers, setProviders] = React.useState({});
    return {
      config: { providers },
      patchConfig: async (patch: { providers: object }) => {
        host.patch(patch);
        setProviders(patch.providers);
      },
    };
  },
}));
vi.mock("@/runtime/host-features", async (original) => ({
  ...(await original<Record<string, unknown>>()),
  useHostFeature: () => host.supported,
}));
vi.mock("@/hooks/use-providers-snapshot", () => ({ useProvidersSnapshot: () => ({}) }));
vi.mock("@/hooks/use-acp-provider-catalog", () => ({ readAcpProviderInstallGuide: () => null }));
vi.mock("@/components/provider-installation", () => ({
  useProviderInstallation: () => ({ state: { status: "unsupported" } }),
}));
vi.mock("@/components/provider-installation-section", () => ({
  ProviderInstallationSection: () => null,
}));
vi.mock("./provider-config", () => ({ useProviderConfigActions: () => ({}) }));
vi.mock("./provider-models", () => ({ ProviderModels: () => null }));
vi.mock("./diagnostic-sheet", () => ({ DiagnosticSheet: () => null }));

test("only a supporting OMP host offers background idle, off until enabled", async () => {
  vi.stubGlobal("React", React);
  await i18n.changeLanguage("en");
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const view = within(container);
  const name = "Go idle when only background jobs are running";
  function render(provider: string) {
    const entry = {
      provider,
      label: provider,
      enabled: true,
      models: [],
      modes: [],
      status: "ready" as const,
    };
    act(() =>
      root.render(
        <ProviderDetail
          serverId="host"
          detail={{
            provider,
            label: provider,
            presence: { kind: "found", entry },
            removing: false,
            remove: vi.fn(),
            canRemove: () => false,
          }}
        />,
      ),
    );
  }
  try {
    render("pi");
    expect(view.queryByRole("switch", { name })).toBeNull();
    host.supported = false;
    render("omp");
    expect(view.queryByRole("switch", { name })).toBeNull();
    host.supported = true;
    render("omp");
    const toggle = view.getByRole("switch", { name });
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    for (const enabled of [true, false]) {
      await userEvent.click(toggle);
      await expect.poll(() => toggle.getAttribute("aria-checked")).toBe(String(enabled));
      expect(host.patch).toHaveBeenLastCalledWith({
        providers: { omp: { idleDuringBackgroundWork: enabled } },
      });
    }
    expect(host.patch).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  }
});
