import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { afterEach, describe, expect, it } from "vitest";
import { ALL_HOSTS_OPTION_ID } from "@/components/hosts/host-picker";
import { HostFilter } from "@/components/hosts/host-filter";
import { HOST_ICONS } from "@/hosts/appearance";
import { HostIconGlyph } from "@/hosts/host-icon-glyph";
import { HostStatusIcon } from "@/hosts/host-status-icon";
import { getHostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";

interface Mounted {
  root: Root;
  container: HTMLDivElement;
}

const mountedRoots: Mounted[] = [];
const noopSelectHost = () => undefined;

function mount(element: React.ReactElement): HTMLDivElement {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  act(() =>
    root.render(
      <CoreRegistriesProvider>
        <QueryClientProvider client={queryClient}>{element}</QueryClientProvider>
      </CoreRegistriesProvider>,
    ),
  );
  mountedRoots.push({ root, container });
  return container;
}

afterEach(async () => {
  for (const mounted of mountedRoots.splice(0)) {
    act(() => mounted.root.unmount());
    mounted.container.remove();
  }
  const store = getHostRuntimeStore();
  for (const host of Array.from(store.getHosts())) {
    await store.removeHost(host.serverId);
  }
  useSessionStore.setState({ sessions: {} });
});

describe("HostStatusIcon", () => {
  it("renders a sized icon container with an absolutely positioned corner status dot", () => {
    const container = mount(
      <HostStatusIcon serverId="srv_unknown" size="sm" backdrop="surface0" />,
    );

    const root = container.querySelector('[data-testid="host-status-icon"]');
    const dot = container.querySelector('[data-testid="host-status-icon-dot"]');

    expect(root).not.toBeNull();
    expect(dot).not.toBeNull();

    const rootStyle = getComputedStyle(root!);
    expect(rootStyle.width).toBe("14px");
    expect(rootStyle.height).toBe("14px");
    expect(rootStyle.position).toBe("relative");

    const dotStyle = getComputedStyle(dot!);
    expect(dotStyle.position).toBe("absolute");
    expect(dotStyle.width).toBe("8px");
    expect(dotStyle.height).toBe("8px");
    expect(dotStyle.right).toBe("-2px");
    expect(dotStyle.bottom).toBe("-2px");
    expect(dotStyle.borderTopWidth).toBe("1px");
    // Unregistered serverId defaults to "connecting" (warning) with surface0 knockout ring.
    expect(dotStyle.backgroundColor).toBe("rgb(217, 119, 6)");
    expect(dotStyle.borderTopColor).toBe("rgb(255, 255, 255)");
  });

  it("matches container size and knockout ring border to size and backdrop props", () => {
    const container = mount(
      <HostStatusIcon serverId="srv_backdrop" size="md" backdrop="surface2" />,
    );

    const root = container.querySelector('[data-testid="host-status-icon"]');
    const dot = container.querySelector('[data-testid="host-status-icon-dot"]');

    expect(getComputedStyle(root!).width).toBe("16px");
    expect(getComputedStyle(root!).height).toBe("16px");
    expect(getComputedStyle(dot!).borderTopColor).toBe("rgb(244, 244, 245)");
  });

  it("renders HostStatusIcon on HostFilter when a specific host is selected, not for All hosts", () => {
    const hosts = [
      { serverId: "srv_one", label: "MacBook Pro" },
      { serverId: "srv_two", label: "Devbox" },
    ];
    const container = mount(
      <HostFilter
        hosts={hosts}
        selectedHost="srv_two"
        onSelectHost={noopSelectHost}
        triggerTestID="test-host-filter"
      />,
    );

    const trigger = container.querySelector('[data-testid="test-host-filter"]');
    expect(trigger).not.toBeNull();
    expect(trigger!.querySelector('[data-testid="host-status-icon"]')).not.toBeNull();
    expect(trigger!.querySelector('[data-testid="host-status-icon-dot"]')).not.toBeNull();

    const allHostsContainer = mount(
      <HostFilter
        hosts={hosts}
        selectedHost={ALL_HOSTS_OPTION_ID}
        onSelectHost={noopSelectHost}
        triggerTestID="test-host-filter-all"
      />,
    );
    const allTrigger = allHostsContainer.querySelector('[data-testid="test-host-filter-all"]');
    expect(allTrigger).not.toBeNull();
    expect(allTrigger!.querySelector('[data-testid="host-status-icon"]')).toBeNull();
  });

  it("passes the resolved density size to the Lucide glyph instead of clearing it to undefined", () => {
    const container = mount(
      <HostStatusIcon serverId="srv_density" size="md" density backdrop="surfaceSidebar" />,
    );

    const root = container.querySelector('[data-testid="host-status-icon"]');
    const glyph = root?.querySelector("[data-icon]");

    expect(root).not.toBeNull();
    expect(glyph).not.toBeNull();
    expect(getComputedStyle(root!).width).toBe("16px");
    expect(getComputedStyle(root!).height).toBe("16px");
    expect(glyph!.getAttribute("size")).toBe("16");
  });
});

describe("HostIconGlyph", () => {
  it("preserves densitySize across all icon variants instead of overwriting uniProps.size", () => {
    expect(HOST_ICONS.length).toBeGreaterThan(0);
    for (const icon of HOST_ICONS) {
      const mdContainer = mount(<HostIconGlyph icon={icon} densitySize="md" />);
      const mdGlyph = mdContainer.querySelector("[data-icon]");
      expect(mdGlyph, `${icon} md glyph`).not.toBeNull();
      expect(mdGlyph!.getAttribute("size"), `${icon} md size`).toBe("16");

      const smContainer = mount(<HostIconGlyph icon={icon} densitySize="sm" size={20} />);
      const smGlyph = smContainer.querySelector("[data-icon]");
      expect(smGlyph, `${icon} sm glyph`).not.toBeNull();
      expect(smGlyph!.getAttribute("size"), `${icon} sm size`).toBe("14");
    }
  });

  it("uses explicit size when densitySize is omitted", () => {
    const explicitContainer = mount(<HostIconGlyph icon="desktop" size={20} />);
    const explicitGlyph = explicitContainer.querySelector("[data-icon]");
    expect(explicitGlyph).not.toBeNull();
    expect(explicitGlyph!.getAttribute("size")).toBe("20");

    const defaultContainer = mount(<HostIconGlyph icon="server" />);
    const defaultGlyph = defaultContainer.querySelector("[data-icon]");
    expect(defaultGlyph).not.toBeNull();
    expect(defaultGlyph!.getAttribute("size")).toBe("16");
  });
});
