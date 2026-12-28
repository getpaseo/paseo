import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonPermission, McpServerStatus } from "@getpaseo/protocol/messages";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ToastProvider } from "@/contexts/toast-context";
import { HostRuntimeStoreProvider, type HostRuntimeStore } from "@/runtime/host-runtime";
import { useSessionStore } from "@/stores/session-store";
import {
  connectHostRuntime,
  createConnectedHostClient,
  createHostConnection,
} from "@/test/connected-host";
import { fakeHostRuntime } from "@/test/fake-host-runtime";
import { releasable } from "@/test/releasable";
import { i18n } from "@/i18n/i18next";
import { AccessSection } from "./access-section";
import { ConnectAppSteps } from "./connect-app-sheet";
import { CONNECT_APPS } from "./connect-apps";
import { ApprovalSheet, McpServerApprovalPrompts } from "./approval-prompt";
import { ApprovalCodeSheet, TokenCreator, TokenSheet } from "./grant-sheets";
import { useMcpServer } from "./host";
import {
  createMcpServerModel,
  type McpServerAccess,
  type McpServerAccessLoad,
  type McpServerClient,
  type McpServerConfigPatch,
  type McpServerLoad,
  type McpServerModel,
} from "./model";
import { ServerSection, UrlsSection } from "./server-section";
import { McpServerSettings } from "./settings-page";
import { fakeApproval, fakeCredential, fakeStatus, fakeTunnelStatus } from "./test-fixtures";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

let mountedRuntime: HostRuntimeStore | null = null;
const defaultTunnelProviders = async (): Promise<{ providers: TunnelProviderInfo[] }> => ({
  providers: [],
});
let currentTunnelProviders = defaultTunnelProviders;

function unmount() {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
  mountedRuntime = null;
}

afterEach(() => {
  unmount();
  currentTunnelProviders = defaultTunnelProviders;
});

function recordingModel(overrides: Partial<McpServerClient> = {}): {
  model: McpServerModel;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  const observation = () => ({
    subscribe: () => () => {},
    release: async () => {},
  });
  if (overrides.listTunnelProviders) {
    currentTunnelProviders = overrides.listTunnelProviders;
  }
  const client: McpServerClient = {
    getLastServerInfoMessage: () => ({ features: { mcpServer: true, mcpServerOAuth: true } }),
    observeMcpServerStatus: observation,
    observeMcpServerAccess: observation,
    configureMcpServer: async (patch: McpServerConfigPatch) => {
      calls.push({ configure: patch });
      return fakeStatus();
    },
    listTunnelProviders: async () => ({ providers: [] }),
    createMcpServerToken: async (input: { label: string; permissions: DaemonPermission[] }) => {
      calls.push({ createToken: input });
      return {
        credential: fakeCredential({ label: input.label }),
        token: "pmcp_0123456789abcdef_secret",
      };
    },
    revokeMcpServerCredential: async () => true,
    decideMcpServerApproval: async (input) => {
      calls.push({ decide: input });
    },
    createMcpServerApprovalCode: async (permissions: DaemonPermission[]) => {
      calls.push({ createApprovalCode: permissions });
      return { code: "ABCDE-FGHJK", expiresAt: "2026-01-01T00:10:00.000Z" };
    },
    ...overrides,
  };
  const model = createMcpServerModel({ getClient: () => client, subscribe: () => () => {} });
  model.subscribe(() => {});
  return { model, calls };
}

function mount(node: React.ReactNode, store?: HostRuntimeStore) {
  unmount();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  if (store) {
    mountedRuntime = store;
  } else {
    const fakeHostClient = createConnectedHostClient({
      serverId: "srv-1",
      answers: {
        listTunnelProviders: async () => ({
          requestId: "tunnel-providers",
          ...(await currentTunnelProviders()),
        }),
      },
    });
    mountedRuntime = fakeHostRuntime({ "srv-1": { client: fakeHostClient } });
  }
  act(() => {
    root?.render(
      <HostRuntimeStoreProvider store={mountedRuntime!}>
        <ActionRegistryProvider actions={actions} scopes={scopes}>
          <QueryClientProvider client={queryClient}>
            <I18nextProvider i18n={i18n}>
              <ToastProvider>{node}</ToastProvider>
            </I18nextProvider>
          </QueryClientProvider>
        </ActionRegistryProvider>
      </HostRuntimeStoreProvider>,
    );
  });
}

function byTestId(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`Nothing rendered as ${testID}`);
  return found;
}

async function press(testID: string) {
  await act(async () => {
    byTestId(testID).click();
  });
}

const LISTED_ACCESS: McpServerLoad<McpServerAccess> = {
  kind: "ready",
  value: {
    credentials: [
      fakeCredential(),
      fakeCredential({
        id: "cred-2",
        label: "Build bot",
        permissions: ["daemon.read", "workspace.read", "workspace.write"],
      }),
    ],
    approvals: [],
  },
};

const FORBIDDEN_ACCESS: McpServerAccessLoad = { kind: "forbidden" };
const LOADING_ACCESS: McpServerLoad<McpServerAccess> = { kind: "loading" };
const EMPTY_ACCESS: McpServerLoad<McpServerAccess> = {
  kind: "ready",
  value: { credentials: [], approvals: [] },
};

const ALL_OFF = fakeStatus({ auth: { bearerTokens: false, oauth: false, defaultPermissions: [] } });
const SIGN_IN_ONLY = fakeStatus({
  auth: { bearerTokens: false, oauth: true, defaultPermissions: [] },
});
const BOTH_ON = fakeStatus({ auth: { bearerTokens: true, oauth: true, defaultPermissions: [] } });
const TUNNEL_BOTH_ON = { ...fakeTunnelStatus("https://abc.tunnel.example"), auth: BOTH_ON.auth };

const SIGNED_IN_ACCESS: McpServerLoad<McpServerAccess> = {
  kind: "ready",
  value: {
    credentials: [
      fakeCredential({
        id: "cred-oauth",
        label: "Claude",
        authKind: "oauth",
        redirectHost: "claude.ai",
      }),
    ],
    approvals: [fakeApproval("approval-1", { clientName: "ChatGPT", redirectHost: "chatgpt.com" })],
  },
};

function noop() {}

function AccessWithApprovalPrompt({
  model,
  status,
}: {
  model: McpServerModel;
  status: McpServerStatus;
}) {
  const state = useMcpServer(model);
  if (state.host !== "online") return null;
  return (
    <>
      <AccessSection model={model} status={status} signInSupported access={state.access} />
      {state.prompt ? (
        <ApprovalSheet model={model} approval={state.prompt} hostLabel="Laptop" />
      ) : null}
    </>
  );
}

describe("access", () => {
  it("lists each token with its access while tokens are required", () => {
    const { model } = recordingModel();
    mount(
      <AccessSection model={model} status={fakeStatus()} signInSupported access={LISTED_ACCESS} />,
    );

    expect(byTestId("mcp-server-credential-cred-1").textContent).toContain(
      "Read-only · Never used",
    );
    expect(byTestId("mcp-server-credential-cred-2").textContent).toContain(
      "Orchestrate · Never used",
    );
    expect(byTestId("mcp-server-create-token")).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-server-no-auth-warning"]')).toBeNull();
  });

  it("shows a loading state while tokens are still loading", () => {
    const { model } = recordingModel();
    mount(
      <AccessSection model={model} status={fakeStatus()} signInSupported access={LOADING_ACCESS} />,
    );
    expect(byTestId("mcp-server-access-loading").textContent).toContain("Loading...");
  });

  it("shows nothing, not even the approval-code action, to a device that cannot manage access", () => {
    const { model } = recordingModel();
    mount(
      <AccessSection
        model={model}
        status={fakeStatus()}
        signInSupported
        access={FORBIDDEN_ACCESS}
      />,
    );
    expect(document.querySelector('[data-testid="mcp-server-create-token"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-server-credentials"]')).toBeNull();
    expect(document.body.textContent?.trim()).toBe("");
  });

  it("shows an empty list before the first token", () => {
    const { model } = recordingModel();
    mount(
      <AccessSection model={model} status={fakeStatus()} signInSupported access={EMPTY_ACCESS} />,
    );
    expect(byTestId("mcp-server-credentials").textContent).toBe("No tokens or sign-ins yet.");
  });

  it("with tokens and sign-in off, says every app gets the default access and keeps tokens revocable", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={ALL_OFF} signInSupported access={LISTED_ACCESS} />);

    expect(byTestId("mcp-server-no-auth-warning").textContent).toContain(
      "Every client that can reach an MCP URL gets the default access below.",
    );
    expect(byTestId("mcp-server-default-access").textContent).toContain("None (no tools)");
    expect(document.querySelector('[data-testid="mcp-server-create-token"]')).toBeNull();
    expect(byTestId("mcp-server-revoke-cred-1")).toBeTruthy();
  });

  it("with tokens and sign-in off and none issued, shows no token list", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={ALL_OFF} signInSupported access={EMPTY_ACCESS} />);
    expect(document.querySelector('[data-testid="mcp-server-credentials"]')).toBeNull();
  });

  it("turns tokens off from the switch when no tunnel is configured", async () => {
    const { model, calls } = recordingModel();
    mount(
      <AccessSection model={model} status={fakeStatus()} signInSupported access={EMPTY_ACCESS} />,
    );
    await act(async () => {
      byTestId("mcp-server-auth-bearer").querySelector<HTMLElement>('[role="switch"]')?.click();
    });
    expect(calls).toEqual([{ configure: { auth: { bearerTokens: false } } }]);
  });

  it("locks the last way in on while a tunnel is configured", async () => {
    const { model, calls } = recordingModel();
    mount(
      <AccessSection
        model={model}
        status={fakeTunnelStatus("https://abc.tunnel.example")}
        signInSupported
        access={EMPTY_ACCESS}
      />,
    );
    const row = byTestId("mcp-server-auth-bearer");
    expect(row.textContent).toContain(
      "Required while a tunnel is set. Turn on the other one or stop the tunnel first.",
    );
    await act(async () => {
      row.querySelector<HTMLElement>('[role="switch"]')?.click();
    });
    expect(calls).toEqual([]);

    // With both on, either one can go: the other keeps the tunnel authenticated.
    mount(
      <AccessSection model={model} status={TUNNEL_BOTH_ON} signInSupported access={EMPTY_ACCESS} />,
    );
    await act(async () => {
      byTestId("mcp-server-auth-bearer").querySelector<HTMLElement>('[role="switch"]')?.click();
    });
    expect(calls).toEqual([{ configure: { auth: { bearerTokens: false } } }]);
  });

  it("turns OAuth on from its own switch, and hides it on a host from before sign-in", async () => {
    const { model, calls } = recordingModel();
    mount(
      <AccessSection model={model} status={fakeStatus()} signInSupported access={EMPTY_ACCESS} />,
    );
    await act(async () => {
      byTestId("mcp-server-auth-sign-in").querySelector<HTMLElement>('[role="switch"]')?.click();
    });
    expect(calls).toEqual([{ configure: { auth: { oauth: true } } }]);

    mount(
      <AccessSection
        model={model}
        status={fakeStatus()}
        signInSupported={false}
        access={EMPTY_ACCESS}
      />,
    );
    expect(document.querySelector('[data-testid="mcp-server-auth-sign-in"]')).toBeNull();
  });

  it("with only OAuth on, lists signed-in clients and waiting sign-ins, and offers an approval code from the OAuth menu", async () => {
    let emitAccess: ((snapshot: McpServerAccess) => void) | null = null;
    const { model } = recordingModel({
      observeMcpServerAccess: () => ({
        subscribe: (observer) => {
          emitAccess = observer.snapshot;
          return () => {};
        },
        release: async () => {},
      }),
    });
    act(() => {
      emitAccess?.(SIGNED_IN_ACCESS.value);
      model.dismissPrompt("approval-1");
    });
    mount(<AccessWithApprovalPrompt model={model} status={SIGN_IN_ONLY} />);

    expect(byTestId("mcp-server-credential-cred-oauth").textContent).toContain(
      "Signed in · claude.ai · Read-only · Never used",
    );
    expect(byTestId("mcp-server-approval-approval-1").textContent).toContain(
      "Returns to chatgpt.com · Code 123-456",
    );
    expect(document.querySelector('[data-testid="mcp-server-create-token"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-server-create-code"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-server-no-auth-warning"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-server-approval-approve"]')).toBeNull();

    // Review reopens the prompt for a sign-in the owner closed.
    await act(async () => {
      byTestId("mcp-server-approval-approval-1")
        .querySelector<HTMLElement>('[role="button"]')
        ?.click();
    });
    expect(byTestId("mcp-server-approval-redirect").textContent).toBe("chatgpt.com");
    expect(byTestId("mcp-server-approval-approve")).toBeTruthy();
  });

  it("creates an approval code from the OAuth menu, which only exists while OAuth is on", async () => {
    const { model } = recordingModel();
    mount(
      <AccessSection model={model} status={fakeStatus()} signInSupported access={EMPTY_ACCESS} />,
    );
    expect(document.querySelector('[data-testid="mcp-server-oauth-menu"]')).toBeNull();

    mount(<AccessSection model={model} status={BOTH_ON} signInSupported access={EMPTY_ACCESS} />);
    expect(byTestId("mcp-server-create-token")).toBeTruthy();
    await press("mcp-server-oauth-menu");
    await press("mcp-server-create-code");
    expect(byTestId("mcp-server-code-create")).toBeTruthy();
  });
});

describe("tokens", () => {
  it("creates a read-only token and shows it once with a warning to copy it", async () => {
    const { model, calls } = recordingModel();
    mount(<TokenCreator model={model} defaultName="Build script" />);
    await press("mcp-server-token-create");

    expect(calls).toEqual([
      { createToken: { label: "Build script", permissions: ["daemon.read", "workspace.read"] } },
    ]);
    expect(byTestId("mcp-server-token-value").textContent).toBe("pmcp_0123456789abcdef_secret");
    expect(document.body.textContent).toContain("Copy this token now.");
    expect(document.querySelector('[data-testid="mcp-server-token-create"]')).toBeNull();
  });

  it("creates a read-only approval code and shows it", async () => {
    const { model, calls } = recordingModel();
    mount(<ApprovalCodeSheet model={model} visible onClose={noop} />);
    await press("mcp-server-code-create");

    expect(calls).toEqual([{ createApprovalCode: ["daemon.read", "workspace.read"] }]);
    expect(byTestId("mcp-server-code-value").textContent).toContain("ABCDE-FGHJK");
  });
});

describe("sign-in approval", () => {
  it("shows where the app returns and the code its page shows, then approves read-only", async () => {
    const { model, calls } = recordingModel();
    mount(<ApprovalSheet model={model} approval={fakeApproval("approval-1")} hostLabel="Laptop" />);

    expect(byTestId("mcp-server-approval-redirect").textContent).toBe("claude.ai");
    expect(byTestId("mcp-server-approval-code").textContent).toBe("123-456");
    await press("mcp-server-approval-approve");
    expect(calls).toEqual([
      {
        decide: {
          approvalId: "approval-1",
          decision: "approve",
          permissions: ["daemon.read", "workspace.read"],
        },
      },
    ]);
  });

  it("denies a sign-in", async () => {
    const { model, calls } = recordingModel();
    mount(<ApprovalSheet model={model} approval={fakeApproval("approval-1")} hostLabel="Laptop" />);
    await press("mcp-server-approval-deny");
    expect(calls).toEqual([{ decide: { approvalId: "approval-1", decision: "deny" } }]);
  });
});

function tunnelStatus(
  tunnel: Partial<NonNullable<McpServerStatus["tunnel"]>>,
  overrides: Partial<McpServerStatus> = {},
): McpServerStatus {
  return fakeStatus({
    tunnel: {
      providerId: "cloudflared",
      state: "connecting",
      url: null,
      stability: null,
      detail: null,
      error: null,
      ...tunnel,
    },
    ...overrides,
  });
}

const CLOUDFLARE: TunnelProviderInfo = {
  id: "cloudflared",
  pluginId: "cloudflared-tunnel",
  label: "Cloudflare Tunnel",
  availability: { status: "available" },
};
const TAILSCALE_MISSING: TunnelProviderInfo = {
  id: "tailscale",
  pluginId: "tailscale-funnel",
  label: "Tailscale Funnel",
  availability: {
    status: "unavailable",
    reason: "Tailscale is not installed.",
    fixHint: "Install Tailscale and sign in.",
  },
};

function tunnelRowText(): string {
  return byTestId("mcp-server-tunnel").textContent ?? "";
}

describe("server settings", () => {
  it("shows a loading spinner while the host status is loading", () => {
    const { model } = recordingModel();
    mount(<McpServerSettings serverId="srv-1" model={model} />);
    expect(byTestId("mcp-server-loading")).toBeTruthy();
  });

  it("shows the live status, then every URL in one section: this computer, a tunnel to add, and a custom URL to add", () => {
    const { model } = recordingModel();
    mount(
      <>
        <ServerSection model={model} status={fakeStatus()} />
        <UrlsSection serverId="srv-1" model={model} status={fakeStatus()} />
      </>,
    );

    expect(byTestId("mcp-server-status").textContent).toContain("Listening");
    expect(byTestId("mcp-server-url").textContent).toContain("http://127.0.0.1:6767/mcp");
    expect(byTestId("mcp-server-url").textContent).toContain("This computer");
    expect(tunnelRowText()).toContain("A public HTTPS URL for clients in the cloud");
    expect(byTestId("mcp-server-tunnel-add").textContent).toContain("Add tunnel");
    expect(byTestId("mcp-server-public-url-add").textContent).toContain("Add custom URL");
    expect(document.querySelector('[data-testid="mcp-server-listener"]')).toBeNull();
  });

  it("disables Add tunnel with the reason while Bearer tokens and OAuth are off", () => {
    const { model } = recordingModel();
    mount(<UrlsSection serverId="srv-1" model={model} status={ALL_OFF} />);

    expect(tunnelRowText()).toContain("Turn on Bearer tokens or OAuth to use a tunnel");
    expect(byTestId("mcp-server-tunnel-add").getAttribute("aria-disabled")).toBe("true");

    // OAuth alone is enough for a tunnel.
    mount(<UrlsSection serverId="srv-1" model={model} status={SIGN_IN_ONLY} />);
    expect(tunnelRowText()).not.toContain("Turn on Bearer tokens");
    expect(byTestId("mcp-server-tunnel-add").getAttribute("aria-disabled")).not.toBe("true");
  });

  it("lists an unavailable provider disabled, and shows the chosen tunnel connecting at once", async () => {
    let finishConfigure!: () => void;
    const { model, calls } = recordingModel({
      listTunnelProviders: async () => ({ providers: [CLOUDFLARE, TAILSCALE_MISSING] }),
      configureMcpServer: (patch: McpServerConfigPatch) => {
        calls.push({ configure: patch });
        return new Promise((resolve) => {
          finishConfigure = () => resolve(fakeStatus());
        });
      },
    });
    mount(<UrlsSection serverId="srv-1" model={model} status={fakeStatus()} />);

    await press("mcp-server-tunnel-add");
    await vi.waitFor(() => byTestId("mcp-server-tunnel-provider-cloudflared"));
    const missing = byTestId("mcp-server-tunnel-provider-tailscale");
    expect(missing.textContent).toContain("Unavailable");
    expect(missing.getAttribute("aria-disabled")).toBe("true");

    await press("mcp-server-tunnel-provider-cloudflared");
    expect(calls).toEqual([{ configure: { tunnelProviderId: "cloudflared" } }]);
    expect(tunnelRowText()).toContain("Connecting...");
    await act(async () => finishConfigure());
  });

  it("never shows a saved tunnel as stopped while the server is on", async () => {
    const { model } = recordingModel();
    const local = "http://127.0.0.1:6767/mcp";
    const tunnelUrl = "https://abc.tunnel.example";

    mount(<UrlsSection serverId="srv-1" model={model} status={tunnelStatus({})} />);
    expect(tunnelRowText()).toContain("Connecting...");

    // The server reopens a tunnel the host closed, so it is still on its way up.
    mount(
      <UrlsSection serverId="srv-1" model={model} status={tunnelStatus({ state: "closed" })} />,
    );
    expect(tunnelRowText()).toContain("Connecting...");

    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={tunnelStatus(
          { state: "reconnecting", url: tunnelUrl },
          { mcpUrls: [`${tunnelUrl}/mcp`, local] },
        )}
      />,
    );
    expect(tunnelRowText()).toContain(`${tunnelUrl}/mcp`);
    expect(tunnelRowText()).toContain("Reconnecting...");

    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={fakeTunnelStatus(tunnelUrl, "ephemeral")}
      />,
    );
    expect(tunnelRowText()).toContain(`${tunnelUrl}/mcp`);
    expect(tunnelRowText()).toContain("cloudflared · Changes when it restarts");
    expect(byTestId("mcp-server-tunnel-copy").textContent).toBe("Copy");
    // The tunnel URL has its own row, so the host rows list only this computer.
    expect(document.querySelectorAll('[data-testid="mcp-server-url"]')).toHaveLength(1);

    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={tunnelStatus({}, { enabled: false, mcpUrls: [] })}
      />,
    );
    expect(tunnelRowText()).toContain("cloudflared · Opens when MCP Server is on");
    expect(byTestId("mcp-server-urls").textContent).toContain("Turn on MCP Server to get a URL");
  });

  it("shows why a tunnel failed and retries the same provider", async () => {
    const { model, calls } = recordingModel();
    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={tunnelStatus({
          state: "error",
          error: "cloudflared is not installed or not on PATH. Install cloudflared and retry.",
        })}
      />,
    );

    expect(tunnelRowText()).toContain("Could not open the tunnel");
    expect(byTestId("mcp-server-tunnel-error").textContent).toBe(
      "cloudflared is not installed or not on PATH. Install cloudflared and retry.",
    );
    await press("mcp-server-tunnel-retry");
    expect(calls).toEqual([{ configure: { tunnelProviderId: "cloudflared" } }]);

    // Older hosts end a dropped tunnel as closed, with the provider's error.
    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={tunnelStatus({ state: "closed", error: "cloudflared exited" })}
      />,
    );
    expect(tunnelRowText()).toContain("Could not open the tunnel");
    expect(byTestId("mcp-server-tunnel-error").textContent).toBe("cloudflared exited");
  });

  it("shows a ready tunnel whose URL is also the custom URL", () => {
    const { model } = recordingModel();
    const shared = "https://mcp.example.com";
    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={tunnelStatus(
          { state: "ready", url: shared, stability: "stable" },
          { publicUrl: shared, mcpUrls: [`${shared}/mcp`, "http://127.0.0.1:6767/mcp"] },
        )}
      />,
    );
    expect(tunnelRowText()).toContain(`${shared}/mcp`);
    expect(byTestId("mcp-server-tunnel-copy").textContent).toBe("Copy");
  });

  it("stops a tunnel from its menu", async () => {
    const { model, calls } = recordingModel();
    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={fakeTunnelStatus("https://abc.tunnel.example")}
      />,
    );
    await press("mcp-server-tunnel-menu");
    await press("mcp-server-tunnel-stop");
    expect(calls).toEqual([{ configure: { tunnelProviderId: null } }]);
  });

  it("adds a custom URL from its add row, and removes a saved one from its menu", async () => {
    const { model, calls } = recordingModel();
    mount(<UrlsSection serverId="srv-1" model={model} status={fakeStatus()} />);
    await press("mcp-server-public-url-add");
    expect(byTestId("mcp-server-public-url-input")).toBeTruthy();

    const custom = "https://mcp.example.com";
    mount(
      <UrlsSection
        serverId="srv-1"
        model={model}
        status={fakeStatus({
          publicUrl: custom,
          mcpUrls: [`${custom}/mcp`, "http://127.0.0.1:6767/mcp"],
        })}
      />,
    );
    expect(byTestId("mcp-server-public-url").textContent).toContain(`${custom}/mcp`);
    expect(byTestId("mcp-server-public-url").textContent).toContain("Custom URL");
    await press("mcp-server-public-url-menu");
    await press("mcp-server-public-url-remove");
    expect(calls).toEqual([{ configure: { publicUrl: null } }]);
  });
});

function connectApp(id: (typeof CONNECT_APPS)[number]["id"]) {
  const found = CONNECT_APPS.find((entry) => entry.id === id);
  if (!found) throw new Error(`No app ${id}`);
  return found;
}

describe("setup guides", () => {
  it("puts a new token into the Claude Code command", async () => {
    const { model } = recordingModel();
    mount(
      <ConnectAppSteps
        model={model}
        status={fakeStatus()}
        signInSupported
        app={connectApp("claude-code")}
      />,
    );
    expect(byTestId("mcp-server-connect-snippet").textContent).toContain("Bearer <token>");

    await press("mcp-server-token-create");
    expect(byTestId("mcp-server-connect-snippet").textContent).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer pmcp_0123456789abcdef_secret'",
    );
  });

  it("with tokens and sign-in off, warns and offers no token", () => {
    const { model } = recordingModel();
    mount(
      <ConnectAppSteps model={model} status={ALL_OFF} signInSupported app={connectApp("codex")} />,
    );
    expect(byTestId("mcp-server-connect-no-auth")).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-server-token-create"]')).toBeNull();
    expect(byTestId("mcp-server-connect-snippet").textContent).toBe(
      "codex mcp add paseo --url http://127.0.0.1:6767/mcp",
    );
  });

  it("with only sign-in on, has a local app sign in instead of sending a token", () => {
    const { model } = recordingModel();
    mount(
      <ConnectAppSteps
        model={model}
        status={SIGN_IN_ONLY}
        signInSupported
        app={connectApp("codex")}
      />,
    );
    expect(document.querySelector('[data-testid="mcp-server-token-create"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-server-connect-no-auth"]')).toBeNull();
    expect(byTestId("mcp-server-connect-snippet").textContent).toBe(
      "codex mcp add paseo --url http://127.0.0.1:6767/mcp\ncodex mcp login paseo",
    );
  });

  it("gives Claude the tunnel's HTTPS URL and a button that opens Claude", () => {
    const { model } = recordingModel();
    mount(
      <ConnectAppSteps
        model={model}
        status={TUNNEL_BOTH_ON}
        signInSupported
        app={connectApp("claude")}
      />,
    );
    expect(byTestId("mcp-server-connect-url").textContent).toBe("https://abc.tunnel.example/mcp");
    expect(byTestId("mcp-server-connect-open").textContent).toBe("Open Claude");
    expect(document.querySelector('[data-testid="mcp-server-token-create"]')).toBeNull();
    expect(byTestId("mcp-server-connect-docs").textContent).toBe("Claude MCP docs");
  });

  it("puts a new token into Hermes Agent's config.yaml entry and links its MCP docs", async () => {
    const { model } = recordingModel();
    mount(
      <ConnectAppSteps
        model={model}
        status={fakeStatus()}
        signInSupported
        app={connectApp("hermes")}
      />,
    );
    expect(document.body.textContent).toContain("Add the setup below to ~/.hermes/config.yaml.");

    await press("mcp-server-token-create");
    expect(byTestId("mcp-server-connect-snippet").textContent).toBe(
      [
        "mcp_servers:",
        "  paseo:",
        '    url: "http://127.0.0.1:6767/mcp"',
        "    headers:",
        '      Authorization: "Bearer pmcp_0123456789abcdef_secret"',
      ].join("\n"),
    );
    expect(byTestId("mcp-server-connect-docs").textContent).toBe("Hermes Agent MCP docs");
  });

  it("tells the owner what Claude needs before it can connect", () => {
    const { model } = recordingModel();
    mount(
      <ConnectAppSteps model={model} status={BOTH_ON} signInSupported app={connectApp("claude")} />,
    );
    expect(byTestId("mcp-server-connect-needs-public").textContent).toContain(
      "Claude connects from the internet. Add a tunnel or a custom URL first.",
    );

    const tunnelTokensOnly = fakeTunnelStatus("https://abc.tunnel.example");
    mount(
      <ConnectAppSteps
        model={model}
        status={tunnelTokensOnly}
        signInSupported
        app={connectApp("chatgpt")}
      />,
    );
    expect(byTestId("mcp-server-connect-needs-sign-in").textContent).toContain(
      "ChatGPT cannot send a token. Turn on OAuth first.",
    );
  });
});

describe("reconnect and offline sheet state", () => {
  const SERVER_ID = "srv-reconnect-mcp";

  afterEach(() => {
    useSessionStore.getState().clearSession(SERVER_ID);
  });

  it("retains cached status and access across transient disconnect, disables controls and open sheets offline, and delivers fresh data and prompts on reconnect", async () => {
    const connection = createHostConnection();
    let emitStatus:
      | ((snapshot: { subscriptionId: string; status: McpServerStatus }) => void)
      | null = null;
    let emitAccess:
      | ((snapshot: {
          subscriptionId: string;
          credentials: McpServerAccess["credentials"];
          approvals?: McpServerAccess["approvals"];
        }) => void)
      | null = null;
    const createTokenCalls: unknown[] = [];
    const createCodeCalls: unknown[] = [];
    const configureCalls: unknown[] = [];

    const client = createConnectedHostClient({
      serverId: SERVER_ID,
      connection,
      features: { mcpServer: true, mcpServerOAuth: true },
      answers: {
        getLastServerInfoMessage: () =>
          connection.getState().status === "connected"
            ? {
                status: "server_info",
                serverId: SERVER_ID,
                hostname: "host",
                version: "0.23.0",
                features: { mcpServer: true, mcpServerOAuth: true },
                currentAccount: { id: "acc-alice", label: "Alice", avatarRevision: null },
              }
            : null,
        observeMcpServerStatus: () => ({
          subscriptionId: "sub-status",
          ready: new Promise(() => {}),
          subscribe(observer) {
            emitStatus = observer.snapshot;
            return () => {
              emitStatus = null;
            };
          },
          ...releasable(),
        }),
        observeMcpServerAccess: () => ({
          subscriptionId: "sub-access",
          ready: new Promise(() => {}),
          subscribe(observer) {
            emitAccess = observer.snapshot;
            return () => {
              emitAccess = null;
            };
          },
          ...releasable(),
        }),
        configureMcpServer: async (patch) => {
          configureCalls.push(patch);
          return BOTH_ON;
        },
        createMcpServerToken: async (input) => {
          createTokenCalls.push(input);
          return {
            credential: fakeCredential({ label: input.label }),
            token: "pmcp_token",
          };
        },
        createMcpServerApprovalCode: async (permissions) => {
          createCodeCalls.push(permissions);
          return { code: "ABCDE-FGHJK", expiresAt: "2026-01-01T00:10:00.000Z" };
        },
      },
    });

    const store = await connectHostRuntime({ serverId: SERVER_ID, client });
    await store.upsertConnectionFromListen({
      serverId: SERVER_ID,
      hostname: "Laptop",
      listenAddress: "127.0.0.1:1",
    });
    await vi.waitFor(() => {
      expect(store.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
    });

    try {
      mount(
        <>
          <McpServerSettings serverId={SERVER_ID} />
          <McpServerApprovalPrompts />
        </>,
        store,
      );

      await vi.waitFor(() => {
        expect(emitStatus).not.toBeNull();
        expect(emitAccess).not.toBeNull();
      });

      act(() => {
        emitStatus?.({ subscriptionId: "sub-status", status: BOTH_ON });
        emitAccess?.({
          subscriptionId: "sub-access",
          credentials: [fakeCredential({ id: "cred-1", label: "Alice CLI" })],
          approvals: [fakeApproval("approval-1")],
        });
      });

      expect(byTestId("mcp-server-status").textContent).toContain("Listening");
      expect(byTestId("mcp-server-credential-cred-1").textContent).toContain("Alice CLI");
      expect(byTestId("mcp-server-approval")).toBeTruthy();

      // Open TokenSheet while online before disconnect.
      await act(async () => {
        byTestId("mcp-server-create-token").querySelector<HTMLElement>('[role="button"]')?.click();
      });
      expect(byTestId("mcp-server-token-create")).toBeTruthy();

      // Disconnect host transiently.
      act(() => connection.disconnect());

      // Cached status and credentials stay visible; offline notice appears; approval prompt hides.
      expect(document.querySelector('[data-testid="mcp-server-unavailable"]')).toBeNull();
      expect(byTestId("mcp-server-offline")).toBeTruthy();
      expect(byTestId("mcp-server-status").textContent).toContain("Listening");
      expect(byTestId("mcp-server-credential-cred-1").textContent).toContain("Alice CLI");
      expect(document.querySelector('[data-testid="mcp-server-approval"]')).toBeNull();

      // Host controls and open TokenSheet submit button are disabled offline.
      expect(
        byTestId("mcp-server-enabled")
          .querySelector<HTMLElement>('[role="switch"]')
          ?.getAttribute("aria-disabled"),
      ).toBe("true");
      expect(byTestId("mcp-server-revoke-cred-1").getAttribute("aria-disabled")).toBe("true");
      expect(byTestId("mcp-server-token-create").getAttribute("aria-disabled")).toBe("true");
      await press("mcp-server-token-create");
      expect(createTokenCalls).toEqual([]);
      expect(document.querySelector('[data-testid="mcp-server-token-offline"]')).toBeTruthy();

      // Reconnect: cached UI stays visible and approval prompt stays closed until fresh access arrives.
      act(() => connection.reconnect());
      await vi.waitFor(() => {
        expect(store.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
      });
      expect(byTestId("mcp-server-status").textContent).toContain("Listening");
      expect(document.querySelector('[data-testid="mcp-server-approval"]')).toBeNull();
      expect(byTestId("mcp-server-token-create").getAttribute("aria-disabled")).not.toBe("true");

      // Fresh status alone must NOT pop the stale approval prompt.
      act(() => {
        emitStatus?.({ subscriptionId: "sub-status", status: BOTH_ON });
      });
      expect(document.querySelector('[data-testid="mcp-server-approval"]')).toBeNull();

      // Fresh access updates the rendered credential label and keeps the prompt closed when none wait.
      act(() => {
        emitAccess?.({
          subscriptionId: "sub-access",
          credentials: [fakeCredential({ id: "cred-1", label: "Alice Reconnected CLI" })],
          approvals: [],
        });
      });
      expect(byTestId("mcp-server-credential-cred-1").textContent).toContain(
        "Alice Reconnected CLI",
      );
      expect(document.querySelector('[data-testid="mcp-server-approval"]')).toBeNull();

      // A new waiting approval arriving on the reconnected subscription opens the prompt.
      act(() => {
        emitAccess?.({
          subscriptionId: "sub-access",
          credentials: [fakeCredential({ id: "cred-1", label: "Alice Reconnected CLI" })],
          approvals: [
            fakeApproval("approval-fresh", {
              clientName: "Cursor",
              redirectHost: "cursor.com",
              verificationCode: "789-012",
            }),
          ],
        });
      });
      expect(byTestId("mcp-server-approval-redirect").textContent).toBe("cursor.com");
      expect(byTestId("mcp-server-approval-code").textContent).toBe("789-012");
      expect(configureCalls).toEqual([]);
      expect(createCodeCalls).toEqual([]);
    } finally {
      store.dispose();
    }
  });

  it("closes open Add tunnel and Default access menus when the host disconnects so offline selections cannot mutate", async () => {
    const connection = createHostConnection();
    const configureCalls: unknown[] = [];
    const client = createConnectedHostClient({
      serverId: SERVER_ID,
      connection,
      features: { mcpServer: true, mcpServerOAuth: true },
      answers: {
        getLastServerInfoMessage: () =>
          connection.getState().status === "connected"
            ? {
                status: "server_info",
                serverId: SERVER_ID,
                hostname: "host",
                version: "0.23.0",
                features: { mcpServer: true, mcpServerOAuth: true },
              }
            : null,
        listTunnelProviders: async () => ({
          requestId: "tunnel-providers",
          providers: [CLOUDFLARE],
        }),
        observeMcpServerStatus: () => ({
          subscriptionId: "sub-status",
          ready: Promise.resolve({ subscriptionId: "sub-status", status: BOTH_ON }),
          subscribe(observer) {
            observer.snapshot({ subscriptionId: "sub-status", status: BOTH_ON });
            return () => {};
          },
          ...releasable(),
        }),
        observeMcpServerAccess: () => ({
          subscriptionId: "sub-access",
          ready: Promise.resolve({
            subscriptionId: "sub-access",
            credentials: [],
            approvals: [],
          }),
          subscribe(observer) {
            observer.snapshot({
              subscriptionId: "sub-access",
              credentials: [],
              approvals: [],
            });
            return () => {};
          },
          ...releasable(),
        }),
        configureMcpServer: async (patch) => {
          configureCalls.push(patch);
          return BOTH_ON;
        },
      },
    });
    const store = await connectHostRuntime({ serverId: SERVER_ID, client });

    try {
      // 1. Open Add tunnel with Cloudflare loaded, then disconnect: menu closes & trigger disables.
      mount(<McpServerSettings serverId={SERVER_ID} />, store);
      await vi.waitFor(() => byTestId("mcp-server-tunnel-add"));
      await press("mcp-server-tunnel-add");
      await vi.waitFor(() => byTestId("mcp-server-tunnel-provider-cloudflared"));

      act(() => connection.disconnect());
      expect(
        document.querySelector('[data-testid="mcp-server-tunnel-provider-cloudflared"]'),
      ).toBeNull();
      expect(byTestId("mcp-server-tunnel-add").getAttribute("aria-disabled")).toBe("true");

      // 2. Reconnect with both auth modes off so Default access is shown; open menu, then disconnect.
      act(() => connection.reconnect());
      await vi.waitFor(() => {
        expect(store.getSnapshot(SERVER_ID)?.connectionStatus).toBe("online");
      });
      const model = createMcpServerModel({
        getClient: () =>
          connection.getState().status === "connected"
            ? (client as unknown as McpServerClient)
            : null,
        subscribe: (listener) => store.subscribe(SERVER_ID, listener),
      });
      const stop = model.subscribe(() => {});
      mount(
        <AccessSection model={model} status={ALL_OFF} signInSupported access={EMPTY_ACCESS} />,
        store,
      );

      await act(async () => {
        byTestId("mcp-server-default-access")
          .querySelector<HTMLElement>('[role="button"]')
          ?.click();
      });
      await vi.waitFor(() => {
        expect(document.body.textContent).toContain("Read-only");
      });

      act(() => connection.disconnect());
      expect(document.body.textContent).not.toContain("Orchestrate");
      expect(
        byTestId("mcp-server-default-access")
          .querySelector<HTMLElement>('[role="button"]')
          ?.getAttribute("aria-disabled"),
      ).toBe("true");
      expect(configureCalls).toEqual([]);
      stop();
    } finally {
      store.dispose();
    }
  });

  it("disables ApprovalCodeSheet and TokenSheet cleanly from useMcpServer when the model goes offline", async () => {
    let online = true;
    const listeners = new Set<() => void>();
    const calls: unknown[] = [];
    const observation = () => ({ subscribe: () => () => {}, release: async () => {} });
    const client: McpServerClient = {
      getLastServerInfoMessage: () =>
        online ? { features: { mcpServer: true, mcpServerOAuth: true } } : null,
      observeMcpServerStatus: observation,
      observeMcpServerAccess: observation,
      configureMcpServer: async () => fakeStatus(),
      listTunnelProviders: async () => ({ providers: [] }),
      createMcpServerToken: async (input) => {
        calls.push({ createToken: input });
        return { credential: fakeCredential(), token: "pmcp_tok" };
      },
      revokeMcpServerCredential: async () => true,
      decideMcpServerApproval: async () => {},
      createMcpServerApprovalCode: async (permissions) => {
        calls.push({ createApprovalCode: permissions });
        return { code: "ABCDE-FGHJK", expiresAt: "2026-01-01T00:10:00.000Z" };
      },
    };
    const model = createMcpServerModel({
      getClient: () => client,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const stop = model.subscribe(() => {});

    mount(
      <>
        <TokenSheet model={model} visible onClose={noop} />
        <ApprovalCodeSheet model={model} visible onClose={noop} />
      </>,
    );
    expect(byTestId("mcp-server-token-create").getAttribute("aria-disabled")).not.toBe("true");
    expect(byTestId("mcp-server-code-create").getAttribute("aria-disabled")).not.toBe("true");

    act(() => {
      online = false;
      for (const listener of listeners) listener();
    });

    expect(byTestId("mcp-server-token-create").getAttribute("aria-disabled")).toBe("true");
    expect(byTestId("mcp-server-code-create").getAttribute("aria-disabled")).toBe("true");
    await press("mcp-server-token-create");
    await press("mcp-server-code-create");
    expect(calls).toEqual([]);
    stop();
  });
});
