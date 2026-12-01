/**
 * @vitest-environment jsdom
 */
import { i18n as testI18n } from "@/i18n/i18next";
import React, { type ReactElement } from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRoot } from "react-dom/client";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { useWorkspaceScriptActions } from "./use-workspace-script-actions";
import { WorkspaceScriptsButton } from "./workspace-scripts-button";
import { useWorkspaceScriptsMenuPages } from "./workspace-scripts-menu-pages";

void testI18n;

const {
  theme,
  startWorkspaceScriptMock,
  killTerminalMock,
  listTunnelProvidersMock,
  openWorkspaceScriptTunnelMock,
  closeWorkspaceScriptTunnelMock,
  setStringAsyncMock,
  copiedToastMock,
  openExternalUrlMock,
  openedSubPagesMock,
  sessionStateMock,
} = vi.hoisted(() => {
  const hoistedTheme = {
    spacing: { 1: 4, 1.5: 6, 2: 8, 3: 12 },
    borderWidth: { 1: 1 },
    borderRadius: { md: 6, lg: 8 },
    fontSize: { xs: 11, sm: 12, base: 13 },
    fontWeight: { normal: "400", medium: "500" },
    colors: {
      foreground: "#fff",
      foregroundMuted: "#aaa",
      popoverForeground: "#fff",
      surface2: "#222",
      borderAccent: "#444",
      statusDanger: "#ff453a",
      statusSuccess: "#30d158",
      palette: {
        blue: { 500: "#0a84ff" },
        green: { 500: "#30d158" },
        red: { 300: "#ff9f99", 500: "#ff453a" },
      },
    },
  };

  return {
    theme: hoistedTheme,
    startWorkspaceScriptMock: vi.fn(async () => ({
      terminalId: "terminal-script-1",
      requestId: "start-1",
      workspaceId: "workspace-1",
      scriptName: "dev",
      error: null,
    })),
    killTerminalMock: vi.fn(async () => ({
      terminalId: "terminal-script-1",
      success: true,
      requestId: "request-1",
    })),
    listTunnelProvidersMock: vi.fn(
      async (): Promise<{ requestId: string; providers: TunnelProviderInfo[] }> => ({
        requestId: "req-providers",
        providers: [],
      }),
    ),
    openWorkspaceScriptTunnelMock: vi.fn(
      async (): Promise<{ requestId: string; workspaceId: string; error: string | null }> => ({
        requestId: "req-open",
        workspaceId: "workspace-1",
        error: null,
      }),
    ),
    closeWorkspaceScriptTunnelMock: vi.fn(
      async (): Promise<{ requestId: string; workspaceId: string; error: string | null }> => ({
        requestId: "req-close",
        workspaceId: "workspace-1",
        error: null,
      }),
    ),
    setStringAsyncMock: vi.fn(async () => true),
    copiedToastMock: vi.fn(),
    openExternalUrlMock: vi.fn(),
    openedSubPagesMock: vi.fn((_id: string) => {}),
    sessionStateMock: {
      supportsTunnels: false,
    },
  };
});

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

vi.mock("react-native-unistyles", () => ({
  StyleSheet: {
    create: (factory: unknown) => (typeof factory === "function" ? factory(theme) : factory),
  },
  withUnistyles:
    (Component: React.ComponentType<Record<string, unknown>>) =>
    ({
      uniProps,
      ...rest
    }: {
      uniProps?: (theme: unknown) => Record<string, unknown>;
    } & Record<string, unknown>) => {
      const themed = uniProps ? uniProps(theme) : {};
      return React.createElement(Component, { ...rest, ...themed });
    },
}));

const { electron, forward } = vi.hoisted(() => ({
  electron: vi.fn(() => false),
  forward: vi.fn(),
}));
vi.mock("@/desktop/browser/proxy", () => ({
  readHostBrowserRouting: () => ({
    kind: "remote",
    support: "supported",
    target: "tcp://remote.test:6767",
  }),
}));
vi.mock("@/desktop/workspace-port-forward", () => ({ invokeWorkspacePortForward: forward }));
vi.mock("@/constants/platform", () => ({
  getIsElectron: electron,
  isNative: false,
  isWeb: true,
}));

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeSnapshot: () => ({ activeConnection: null }),
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: <T,>(
    selector: (state: {
      sessions: Record<
        string,
        {
          serverInfo?: {
            features?: { tunnelProviders?: boolean; workspaceScriptTunnels?: boolean };
          };
          workspaces?: Map<string, unknown>;
        }
      >;
    }) => T,
  ) =>
    selector({
      sessions: {
        "test-server": {
          serverInfo: {
            features: {
              tunnelProviders: true,
              workspaceScriptTunnels: sessionStateMock.supportsTunnels,
            },
          },
          workspaces: new Map(),
        },
      },
    }),
}));

vi.mock("@/contexts/toast-context", () => ({
  useToast: () => ({ show: vi.fn(), error: vi.fn(), copied: copiedToastMock }),
}));

vi.mock("expo-clipboard", () => ({
  setStringAsync: setStringAsyncMock,
}));

vi.mock("@/utils/open-external-url", () => ({
  openExternalUrl: openExternalUrlMock,
}));

vi.mock("@/components/ui/loading-spinner", () => ({
  LoadingSpinner: ({ size, color }: { size?: number; color?: string }) =>
    React.createElement("span", {
      "data-icon": "LoadingSpinner",
      "data-size": size,
      "data-color": color,
    }),
}));

vi.mock("@/components/ui/dropdown-menu", () => ({
  DropdownMenu: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({
    children,
    pages,
    testID,
  }: {
    children: React.ReactNode;
    pages?: Array<{ id: string; title: string; content: React.ReactNode }>;
    testID?: string;
  }) => (
    <div data-testid={testID}>
      {children}
      {pages?.map((page) => (
        <div key={page.id} data-testid={`menu-page-${page.id}`}>
          {page.content}
        </div>
      ))}
    </div>
  ),
  DropdownMenuSeparator: () => <div role="separator" />,
  DropdownMenuHint: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="dropdown-menu-hint">{children}</div>
  ),
  DropdownMenuSubTrigger: ({
    children,
    id,
    value,
    testID,
  }: {
    children: React.ReactNode;
    id: string;
    value?: string;
    testID?: string;
  }) => (
    <button type="button" data-testid={testID} data-page-id={id}>
      {children}
      {value ? <span>{value}</span> : null}
    </button>
  ),
  DropdownMenuItem: ({
    children,
    description,
    disabled,
    onSelect,
    trailing,
    testID,
  }: {
    children: React.ReactNode;
    description?: string;
    disabled?: boolean;
    onSelect?: () => void;
    trailing?: React.ReactNode;
    testID?: string;
  }) => (
    <div>
      <button type="button" data-testid={testID} disabled={disabled} onClick={onSelect}>
        {children}
        {description ? <span>{description}</span> : null}
      </button>
      {trailing ? (
        <div data-testid={testID ? `${testID}-trailing` : undefined}>{trailing}</div>
      ) : null}
    </div>
  ),
  DropdownMenuTrigger: ({
    children,
    testID,
  }: {
    children:
      | React.ReactNode
      | ((state: { hovered: boolean; pressed: boolean; open: boolean }) => React.ReactNode);
    testID?: string;
  }) => (
    <button type="button" data-testid={testID}>
      {typeof children === "function"
        ? children({ hovered: false, pressed: false, open: true })
        : children}
    </button>
  ),
  useDropdownMenuClose: () => () => {},
  useDropdownMenuSubTrigger: ({ id }: { id: string }) => ({
    anchorRef: { current: null },
    anchorProps: {},
    isOpen: false,
    open: () => openedSubPagesMock(id),
  }),
}));

vi.mock("@/components/ui/tooltip", () => ({
  Tooltip: ({ children }: { children: React.ReactNode }) => children as ReactElement,
  TooltipTrigger: ({ children }: { children: React.ReactNode }) => children as ReactElement,
  TooltipContent: ({ children, testID }: { children: React.ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
}));

vi.mock("lucide-react-native", () => {
  const createIcon = (name: string) => (props: Record<string, unknown>) =>
    React.createElement("span", {
      "data-icon": name,
      "data-color": props.color,
      "data-size": props.size,
      "data-testid": props.testID,
    });
  return {
    ArrowLeftRight: createIcon("ArrowLeftRight"),
    ChevronDown: createIcon("ChevronDown"),
    Copy: createIcon("Copy"),
    Eye: createIcon("Eye"),
    ExternalLink: createIcon("ExternalLink"),
    ChevronRight: createIcon("ChevronRight"),
    Globe: createIcon("Globe"),
    Info: createIcon("Info"),
    Play: createIcon("Play"),
    Radio: createIcon("Radio"),
    RotateCw: createIcon("RotateCw"),
    Square: createIcon("Square"),
    SquareTerminal: createIcon("SquareTerminal"),
  };
});

vi.mock("react-native", async () => {
  const actual = await vi.importActual<Record<string, unknown>>("react-native");
  return actual;
});

function script(
  input: Partial<WorkspaceScriptPayload> & Pick<WorkspaceScriptPayload, "scriptName">,
): WorkspaceScriptPayload {
  return {
    scriptName: input.scriptName,
    type: input.type ?? "script",
    hostname: input.hostname ?? input.scriptName,
    port: input.port ?? null,
    localProxyUrl: input.localProxyUrl ?? null,
    publicProxyUrl: input.publicProxyUrl ?? null,
    proxyUrl: input.proxyUrl ?? null,
    tunnel: input.tunnel ?? null,
    lifecycle: input.lifecycle ?? "stopped",
    health: input.health ?? null,
    exitCode: input.exitCode ?? null,
    terminalId: input.terminalId ?? null,
  };
}

const LIVE_TERMINAL_IDS: string[] = ["terminal-script-1"];

interface RenderScriptsOptions {
  hideLabels?: boolean;
  includeSheetPages?: boolean;
}

const testToast = { show: () => () => {}, error: () => {}, copied: copiedToastMock };
const scriptClient = {
  startWorkspaceScript: startWorkspaceScriptMock,
  killTerminal: killTerminalMock,
  listTunnelProviders: listTunnelProvidersMock,
  openWorkspaceScriptTunnel: openWorkspaceScriptTunnelMock,
  closeWorkspaceScriptTunnel: closeWorkspaceScriptTunnelMock,
};

function ScriptsOwner({
  scripts,
  hideLabels,
  includeSheetPages,
}: {
  scripts: WorkspaceScriptPayload[];
  hideLabels?: boolean;
  includeSheetPages?: boolean;
}) {
  const actions = useWorkspaceScriptActions({
    client: scriptClient,
    serverId: "test-server",
    workspaceId: "workspace-1",
    scripts,
  });
  const sheet = useWorkspaceScriptsMenuPages({
    actions,
    scripts,
    liveTerminalIds: LIVE_TERMINAL_IDS,
    onViewTerminal: () => {},
    onOpenUrlInBrowserTab: () => {},
  });

  return (
    <>
      <WorkspaceScriptsButton
        actions={actions}
        scripts={scripts}
        liveTerminalIds={LIVE_TERMINAL_IDS}
        hideLabels={hideLabels}
      />
      {includeSheetPages ? (
        <div data-testid="sheet-pages">
          {sheet.pages.map((page) => (
            <div key={page.id} data-testid={`sheet-page-${page.id}`}>
              {page.content}
            </div>
          ))}
        </div>
      ) : null}
    </>
  );
}

function renderScripts(
  scripts: WorkspaceScriptPayload[],
  options: RenderScriptsOptions = {},
): {
  rerender: (nextScripts: WorkspaceScriptPayload[]) => Promise<void>;
  unmount: () => void;
} {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });

  function element(nextScripts: WorkspaceScriptPayload[]): ReactElement {
    return (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={testToast}>
          <ScriptsOwner
            scripts={nextScripts}
            hideLabels={options.hideLabels}
            includeSheetPages={options.includeSheetPages}
          />
        </ToastApiProvider>
      </QueryClientProvider>
    );
  }

  act(() => {
    root.render(element(scripts));
  });

  return {
    rerender: async (nextScripts) => {
      await act(async () => {
        root.render(element(nextScripts));
      });
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function requireRow(scriptName: string): HTMLElement {
  const row = document.querySelector(`[data-testid="workspace-scripts-item-${scriptName}"]`);
  if (!(row instanceof HTMLElement)) {
    throw new Error(`Missing script row for ${scriptName}`);
  }
  return row;
}

function requirePrimaryIcon(row: HTMLElement): HTMLElement {
  const icon = row.querySelector("[data-icon]");
  if (!(icon instanceof HTMLElement)) {
    throw new Error("Missing row icon");
  }
  return icon;
}

describe("WorkspaceScriptsButton", () => {
  let current: ReturnType<typeof renderScripts> | null = null;

  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal(
      "ResizeObserver",
      class ResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
    document.body.innerHTML = "";
    sessionStateMock.supportsTunnels = false;
    openedSubPagesMock.mockClear();
    startWorkspaceScriptMock.mockClear();
    killTerminalMock.mockClear();
    listTunnelProvidersMock.mockReset();
    listTunnelProvidersMock.mockResolvedValue({ requestId: "req-providers", providers: [] });
    openWorkspaceScriptTunnelMock.mockReset();
    openWorkspaceScriptTunnelMock.mockResolvedValue({
      requestId: "req-open",
      workspaceId: "workspace-1",
      error: null,
    });
    closeWorkspaceScriptTunnelMock.mockReset();
    closeWorkspaceScriptTunnelMock.mockResolvedValue({
      requestId: "req-close",
      workspaceId: "workspace-1",
      error: null,
    });
    setStringAsyncMock.mockClear();
    copiedToastMock.mockClear();
    openExternalUrlMock.mockClear();
  });

  afterEach(() => {
    current?.unmount();
    current = null;
    electron.mockReturnValue(false);
    vi.unstubAllGlobals();
  });

  it("starts and stops a service forward independently of opening the preview", async () => {
    electron.mockReturnValue(true);
    forward.mockImplementation(async (action) => (action === "start" ? 34343 : null));
    current = renderScripts([
      script({
        scriptName: "web",
        type: "service",
        lifecycle: "running",
        terminalId: "term",
        port: 3000,
      }),
    ]);
    const start = screen.getByRole("button", { name: "Forward to this computer" });
    await waitFor(() => expect(start.getAttribute("aria-disabled")).not.toBe("true"));
    fireEvent.click(start);
    const stop = await screen.findByRole("button", { name: "Stop forwarding" });
    expect(screen.getByText("127.0.0.1:34343")).toBeTruthy();
    fireEvent.click(stop);
    const target = {
      serverId: "test-server",
      workspaceId: "workspace-1",
      terminalId: "term",
      port: 3000,
    };
    await waitFor(() => expect(forward).toHaveBeenCalledWith("stop", target));
    expect(forward).toHaveBeenCalledWith("start", target);
  });

  it("keeps completed script row icons visible and muted while the menu content stays mounted", async () => {
    current = renderScripts([
      script({
        scriptName: "typecheck",
        lifecycle: "running",
        terminalId: "terminal-script-1",
      }),
    ]);

    let row = requireRow("typecheck");
    let icon = requirePrimaryIcon(row);
    expect(icon.dataset.icon).toBe("SquareTerminal");
    expect(icon.dataset.color).toBe(theme.colors.palette.blue[500]);

    await current.rerender([
      script({
        scriptName: "typecheck",
        lifecycle: "stopped",
        exitCode: 0,
        terminalId: "terminal-script-1",
      }),
    ]);

    row = requireRow("typecheck");
    icon = requirePrimaryIcon(row);
    expect(icon.dataset.icon).toBe("SquareTerminal");
    expect(icon.dataset.color).toBe(theme.colors.foregroundMuted);
    expect(row.textContent).toContain("typecheck");
    expect(row.textContent).toContain("exit 0");
    expect(row.querySelector('[data-testid="workspace-scripts-start-typecheck"]')).not.toBeNull();

    await current.rerender([
      script({
        scriptName: "typecheck",
        lifecycle: "stopped",
        exitCode: 7,
        terminalId: "terminal-script-1",
      }),
    ]);

    row = requireRow("typecheck");
    icon = requirePrimaryIcon(row);
    expect(icon.dataset.icon).toBe("SquareTerminal");
    expect(icon.dataset.color).toBe(theme.colors.foregroundMuted);
    expect(row.textContent).toContain("exit 7");
    expect(row.querySelector('[data-testid="workspace-scripts-start-typecheck"]')).not.toBeNull();
  });

  it("uses service icon color for service health and running unknown status only", () => {
    current = renderScripts([
      script({
        scriptName: "web",
        type: "service",
        lifecycle: "running",
        health: "healthy",
        port: 3000,
      }),
      script({
        scriptName: "api",
        type: "service",
        lifecycle: "running",
        health: "unhealthy",
        port: 4000,
      }),
      script({
        scriptName: "worker",
        type: "service",
        lifecycle: "running",
        health: null,
        port: 5000,
      }),
      script({
        scriptName: "old-service",
        type: "service",
        lifecycle: "stopped",
        exitCode: 1,
      }),
    ]);

    expect(requirePrimaryIcon(requireRow("web")).dataset.color).toBe(
      theme.colors.palette.green[500],
    );
    expect(requirePrimaryIcon(requireRow("api")).dataset.color).toBe(theme.colors.palette.red[500]);
    expect(requirePrimaryIcon(requireRow("worker")).dataset.color).toBe(
      theme.colors.palette.blue[500],
    );
    expect(requirePrimaryIcon(requireRow("old-service")).dataset.color).toBe(
      theme.colors.foregroundMuted,
    );
  });

  it("keeps the trigger caret in split presentation", () => {
    current = renderScripts([script({ scriptName: "dev" })]);

    const trigger = document.querySelector('[data-testid="workspace-scripts-button"]');
    expect(trigger?.querySelector('[data-icon="ChevronDown"]')).not.toBeNull();
  });

  it("shows localhost:<port> directly and copies it without a route selector", () => {
    current = renderScripts([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 57483,
        terminalId: "terminal-script-1",
      }),
    ]);

    const row = requireRow("dev");
    expect(row.textContent).toContain("localhost:57483");
    expect(row.querySelector('[data-testid="workspace-scripts-route-dev"]')).toBeNull();

    const copyButton = row.querySelector('[data-testid="workspace-scripts-copy-dev"]');
    expect(copyButton).not.toBeNull();
    fireEvent.click(copyButton as HTMLElement);
    expect(setStringAsyncMock).toHaveBeenCalledWith("http://localhost:57483");
    expect(copiedToastMock).toHaveBeenCalledWith("localhost:57483");
  });

  it("hides Tunnel controls on a daemon with tunnel providers but no script tunnels", () => {
    sessionStateMock.supportsTunnels = false;

    current = renderScripts([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 57483,
        terminalId: "terminal-script-1",
      }),
    ]);

    expect(document.querySelector('[data-testid="workspace-scripts-tunnel-dev"]')).toBeNull();
    expect(listTunnelProvidersMock).not.toHaveBeenCalled();
  });

  it("lists available and unavailable tunnel providers and opens an exposure on click", async () => {
    sessionStateMock.supportsTunnels = true;
    listTunnelProvidersMock.mockResolvedValue({
      requestId: "req-providers",
      providers: [
        {
          id: "cloudflare-tunnel",
          pluginId: "cloudflare-tunnel",
          label: "Cloudflare Tunnel",
          description: "Quick public HTTPS URL via cloudflared",
          availability: {
            status: "available",
          },
        },
        {
          id: "tailscale-funnel",
          pluginId: "tailscale-funnel",
          label: "Tailscale Funnel",
          description: "Stable tailnet HTTPS URL",
          availability: {
            status: "unavailable",
            reason: "Tailscale is not logged in",
            fixHint: "Run tailscale up to connect",
          },
        },
      ],
    });

    current = renderScripts([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 57483,
        terminalId: "terminal-script-1",
      }),
    ]);

    const tunnelTrigger = document.querySelector(
      '[data-testid="workspace-scripts-tunnel-dev"]',
    ) as HTMLElement;
    // The tunnel is an address of the service: no leading mark of its own, a chevron to its picker.
    expect(tunnelTrigger.textContent).toBe("Tunnel");
    expect(tunnelTrigger.querySelector('[data-icon="Radio"]')).toBeNull();
    expect(tunnelTrigger.querySelector('[data-icon="ChevronRight"]')).not.toBeNull();
    fireEvent.click(tunnelTrigger);
    expect(openedSubPagesMock).toHaveBeenCalledWith("workspace-scripts-tunnel/dev");

    let cloudflareOption: HTMLButtonElement | null = null;
    await waitFor(() => {
      cloudflareOption = document.querySelector(
        '[data-testid="workspace-scripts-tunnel-dev-provider-cloudflare-tunnel"]',
      ) as HTMLButtonElement | null;
      expect(cloudflareOption).not.toBeNull();
    });
    const tailscaleOption = document.querySelector(
      '[data-testid="workspace-scripts-tunnel-dev-provider-tailscale-funnel"]',
    ) as HTMLButtonElement | null;

    expect(cloudflareOption).not.toBeNull();
    expect(cloudflareOption!.disabled).toBe(false);
    expect(tailscaleOption).not.toBeNull();
    expect(tailscaleOption?.disabled).toBe(true);
    // Rows carry the provider name only; status and details sit beside it, details behind the tip.
    expect(cloudflareOption!.textContent).toBe("Cloudflare Tunnel");
    expect(tailscaleOption?.textContent).toBe("Tailscale Funnel");
    const cloudflareTrailing = document.querySelector(
      '[data-testid="workspace-scripts-tunnel-dev-provider-cloudflare-tunnel-trailing"]',
    );
    expect(cloudflareTrailing?.textContent).not.toContain("Unavailable");
    expect(cloudflareTrailing?.textContent).toContain("Quick public HTTPS URL via cloudflared");
    const tailscaleTrailing = document.querySelector(
      '[data-testid="workspace-scripts-tunnel-dev-provider-tailscale-funnel-trailing"]',
    );
    expect(tailscaleTrailing?.textContent).toContain("Unavailable");
    expect(
      tailscaleTrailing?.querySelector(
        '[data-testid="workspace-scripts-tunnel-dev-provider-tailscale-funnel-info"]',
      ),
    ).not.toBeNull();
    expect(tailscaleTrailing?.textContent).toContain("Tailscale is not logged in");
    expect(tailscaleTrailing?.textContent).toContain("Run tailscale up to connect");

    fireEvent.click(cloudflareOption!);
    await waitFor(() => {
      expect(openWorkspaceScriptTunnelMock).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        scriptName: "dev",
        providerId: "cloudflare-tunnel",
      });
    });
  });

  it("renders connecting, ready, and error tunnel states with Open, Copy, and Stop actions", async () => {
    sessionStateMock.supportsTunnels = true;
    listTunnelProvidersMock.mockResolvedValue({
      requestId: "req-providers",
      providers: [
        {
          id: "cloudflare-tunnel",
          pluginId: "cloudflare-tunnel",
          label: "Cloudflare Tunnel",
          availability: { status: "available" },
        },
      ],
    });

    current = renderScripts([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 57483,
        terminalId: "terminal-script-1",
        tunnel: {
          exposureId: "service:workspace-1:dev",
          providerId: "cloudflare-tunnel",
          state: "connecting",
          url: null,
          stability: null,
          detail: null,
          error: null,
        },
      }),
    ]);

    let activeBlock = document.querySelector('[data-testid="workspace-scripts-tunnel-active-dev"]');
    expect(activeBlock?.textContent).toContain("Connecting...");
    expect(
      activeBlock?.querySelector('[data-testid="workspace-scripts-tunnel-stop-dev"]'),
    ).not.toBeNull();

    await current.rerender([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 57483,
        terminalId: "terminal-script-1",
        tunnel: {
          exposureId: "service:workspace-1:dev",
          providerId: "cloudflare-tunnel",
          state: "ready",
          url: "https://bright-sky.trycloudflare.com",
          stability: "ephemeral",
          detail: null,
          error: null,
        },
      }),
    ]);

    activeBlock = document.querySelector('[data-testid="workspace-scripts-tunnel-active-dev"]');
    expect(activeBlock?.textContent).toContain("bright-sky.trycloudflare.com");
    // One host row: the provider and the temporary note live in the host's tooltip.
    expect(activeBlock?.textContent).toContain("https://bright-sky.trycloudflare.com");
    expect(activeBlock?.textContent).toContain("· Temporary URL");

    const openButton = activeBlock?.querySelector(
      '[data-testid="workspace-scripts-tunnel-open-dev"]',
    ) as HTMLElement;
    const copyButton = activeBlock?.querySelector(
      '[data-testid="workspace-scripts-tunnel-copy-dev"]',
    ) as HTMLElement;
    const stopButton = activeBlock?.querySelector(
      '[data-testid="workspace-scripts-tunnel-stop-dev"]',
    ) as HTMLElement;

    fireEvent.click(openButton);
    expect(openExternalUrlMock).toHaveBeenCalledWith("https://bright-sky.trycloudflare.com");

    fireEvent.click(copyButton);
    expect(setStringAsyncMock).toHaveBeenCalledWith("https://bright-sky.trycloudflare.com");
    expect(copiedToastMock).toHaveBeenCalledWith("bright-sky.trycloudflare.com");

    fireEvent.click(stopButton);
    await waitFor(() => {
      expect(closeWorkspaceScriptTunnelMock).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        scriptName: "dev",
      });
    });

    await current.rerender([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 57483,
        terminalId: "terminal-script-1",
        tunnel: {
          exposureId: "service:workspace-1:dev",
          providerId: "cloudflare-tunnel",
          state: "error",
          url: null,
          stability: null,
          detail: null,
          error: "cloudflared exited unexpectedly",
        },
      }),
    ]);

    activeBlock = document.querySelector('[data-testid="workspace-scripts-tunnel-active-dev"]');
    expect(activeBlock?.textContent).toContain("cloudflared exited unexpectedly");
  });

  it("shows an inline error if opening a tunnel fails", async () => {
    sessionStateMock.supportsTunnels = true;
    listTunnelProvidersMock.mockResolvedValue({
      requestId: "req-providers",
      providers: [
        {
          id: "cloudflare-tunnel",
          pluginId: "cloudflare-tunnel",
          label: "Cloudflare Tunnel",
          availability: { status: "available" },
        },
      ],
    });
    openWorkspaceScriptTunnelMock.mockRejectedValueOnce(new Error("cloudflared binary missing"));

    current = renderScripts([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 57483,
        terminalId: "terminal-script-1",
      }),
    ]);

    let cloudflareOption: HTMLElement | null = null;
    await waitFor(() => {
      cloudflareOption = document.querySelector(
        '[data-testid="workspace-scripts-tunnel-dev-provider-cloudflare-tunnel"]',
      ) as HTMLElement | null;
      expect(cloudflareOption).not.toBeNull();
    });
    fireEvent.click(cloudflareOption!);

    await waitFor(() => {
      const errorNode = document.querySelector(
        '[data-testid="workspace-scripts-tunnel-error-dev"]',
      );
      expect(errorNode?.textContent).toContain("cloudflared binary missing");
    });
  });

  it("exposes tunnel actions in compact sheet script pages", async () => {
    sessionStateMock.supportsTunnels = true;
    current = renderScripts(
      [
        script({
          scriptName: "dev",
          type: "service",
          lifecycle: "running",
          port: 57483,
          terminalId: "terminal-script-1",
          tunnel: {
            exposureId: "service:workspace-1:dev",
            providerId: "tailscale-funnel",
            state: "ready",
            url: "https://dev.tailnet.ts.net",
            stability: "stable",
            detail: null,
            error: null,
          },
        }),
      ],
      { includeSheetPages: true },
    );

    const scriptPage = document.querySelector('[data-testid="sheet-page-workspace-scripts/dev"]');
    expect(
      scriptPage?.querySelector('[data-testid="workspace-script-dev-tunnel-open"]')?.textContent,
    ).toBe("Open tunnel URLdev.tailnet.ts.net");
    expect(
      scriptPage?.querySelector('[data-testid="workspace-script-dev-tunnel-copy"]')?.textContent,
    ).toBe("Copy tunnel URL");
    expect(scriptPage?.textContent).toContain("Stop tunnel");

    const stopSheetButton = scriptPage?.querySelector(
      '[data-testid="workspace-script-dev-tunnel-stop"]',
    ) as HTMLElement;
    fireEvent.click(stopSheetButton);
    await waitFor(() => {
      expect(closeWorkspaceScriptTunnelMock).toHaveBeenCalledWith({
        workspaceId: "workspace-1",
        scriptName: "dev",
      });
    });
  });

  it("tells compact sheet users that a ready tunnel URL is temporary", () => {
    sessionStateMock.supportsTunnels = true;
    current = renderScripts(
      [
        script({
          scriptName: "dev",
          type: "service",
          lifecycle: "running",
          port: 57483,
          terminalId: "terminal-script-1",
          tunnel: {
            exposureId: "service:workspace-1:dev",
            providerId: "cloudflare-tunnel",
            state: "ready",
            url: "https://cool-breeze.trycloudflare.com",
            stability: "ephemeral",
            detail: null,
            error: null,
          },
        }),
      ],
      { includeSheetPages: true },
    );

    const scriptPage = document.querySelector('[data-testid="sheet-page-workspace-scripts/dev"]');
    expect(
      scriptPage?.querySelector('[data-testid="workspace-script-dev-tunnel-open"]')?.textContent,
    ).toBe("Open tunnel URLcool-breeze.trycloudflare.com · Temporary URL");
    expect(
      scriptPage?.querySelector('[data-testid="workspace-script-dev-tunnel-copy"]')?.textContent,
    ).toBe("Copy tunnel URL");
  });

  it("stops a running script through its terminal", async () => {
    current = renderScripts([
      script({
        scriptName: "dev",
        lifecycle: "running",
        terminalId: "terminal-script-1",
      }),
    ]);

    const stopButton = requireRow("dev").querySelector(
      '[data-testid="workspace-scripts-stop-dev"]',
    );
    expect(stopButton).not.toBeNull();
    fireEvent.click(stopButton as HTMLElement);
    await act(async () => {});

    expect(killTerminalMock).toHaveBeenCalledWith("terminal-script-1");
  });

  it("uses icon-only actions with view and fixed-position lifecycle controls", async () => {
    current = renderScripts([
      script({
        scriptName: "dev",
        lifecycle: "stopped",
        terminalId: "terminal-script-1",
      }),
    ]);

    let row = requireRow("dev");
    let buttons = Array.from(row.querySelectorAll("button"));
    expect(buttons).toHaveLength(1);
    expect(buttons.at(-1)?.dataset.testid).toBe("workspace-scripts-start-dev");
    expect(buttons.at(-1)?.querySelector('[data-icon="Play"]')).not.toBeNull();
    expect(buttons.at(-1)?.textContent).toBe("");

    await current.rerender([
      script({
        scriptName: "dev",
        lifecycle: "running",
        terminalId: "terminal-script-1",
      }),
    ]);

    row = requireRow("dev");
    buttons = Array.from(row.querySelectorAll("button"));
    expect(buttons.map((button) => button.dataset.testid)).toEqual([
      "workspace-scripts-view-dev",
      "workspace-scripts-restart-dev",
      "workspace-scripts-stop-dev",
    ]);
    expect(buttons[0]?.querySelector('[data-icon="SquareTerminal"]')).not.toBeNull();
    expect(buttons.at(-1)?.querySelector('[data-icon="Square"]')).not.toBeNull();
    expect(buttons.every((button) => button.textContent === "")).toBe(true);
  });

  it("adds localized tooltips to every icon action", () => {
    current = renderScripts([
      script({
        scriptName: "dev",
        type: "service",
        lifecycle: "running",
        port: 3000,
        terminalId: "terminal-script-1",
      }),
    ]);

    expect(
      document.querySelector('[data-testid="workspace-scripts-view-dev-tooltip"]')?.textContent,
    ).toBe("View terminal");
    expect(
      document.querySelector('[data-testid="workspace-scripts-restart-dev-tooltip"]')?.textContent,
    ).toBe("Restart");
    expect(
      document.querySelector('[data-testid="workspace-scripts-stop-dev-tooltip"]')?.textContent,
    ).toBe("Stop");
    expect(
      document.querySelector('[data-testid="workspace-scripts-copy-dev-tooltip"]')?.textContent,
    ).toBe("Copy URL");
  });

  it("restarts a script once its stopped lifecycle arrives", async () => {
    current = renderScripts([
      script({
        scriptName: "dev",
        lifecycle: "running",
        terminalId: "terminal-script-1",
      }),
    ]);

    const restartButton = requireRow("dev").querySelector(
      '[data-testid="workspace-scripts-restart-dev"]',
    );
    expect(restartButton).not.toBeNull();
    fireEvent.click(restartButton as HTMLElement);
    await act(async () => {});

    expect(killTerminalMock).toHaveBeenCalledWith("terminal-script-1");
    expect(startWorkspaceScriptMock).not.toHaveBeenCalled();

    await current.rerender([
      script({
        scriptName: "dev",
        lifecycle: "stopped",
        exitCode: 0,
        terminalId: "terminal-script-1",
      }),
    ]);
    await act(async () => {});

    expect(startWorkspaceScriptMock).toHaveBeenCalledWith("workspace-1", "dev");
  });
});
