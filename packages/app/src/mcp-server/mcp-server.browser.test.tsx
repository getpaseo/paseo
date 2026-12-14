import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonPermission, McpServerAccess } from "@getpaseo/protocol/messages";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { AccessSection } from "./access-section";
import { ConnectAppSteps } from "./connect-app-sheet";
import { CONNECT_APPS } from "./connect-apps";
import { TokenCreator } from "./grant-sheets";
import {
  createMcpServerModel,
  type McpServerClient,
  type McpServerConfigPatch,
  type McpServerLoad,
  type McpServerModel,
} from "./model";
import { NetworkSection, ServerSection } from "./server-section";
import { McpServerSettings } from "./settings-page";
import { fakeCredential, fakeStatus, fakeTunnelStatus } from "./test-fixtures";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

function unmount() {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
}

afterEach(unmount);

function recordingModel(overrides: Partial<McpServerClient> = {}): {
  model: McpServerModel;
  calls: unknown[];
} {
  const calls: unknown[] = [];
  const observation = () => ({
    subscribe: () => () => {},
    release: async () => {},
  });
  const client: McpServerClient = {
    getLastServerInfoMessage: () => ({ features: { mcpServer: true } }),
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
    ...overrides,
  };
  const model = createMcpServerModel({ getClient: () => client, subscribe: () => () => {} });
  model.subscribe(() => {});
  return { model, calls };
}

function mount(node: React.ReactNode) {
  unmount();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const scopes = createActionScopeStore();
  const actions = createActionRegistry({ scopes });
  act(() => {
    root?.render(
      <ActionRegistryProvider actions={actions} scopes={scopes}>
        <QueryClientProvider client={queryClient}>
          <I18nextProvider i18n={i18n}>
            <ToastProvider>{node}</ToastProvider>
          </I18nextProvider>
        </QueryClientProvider>
      </ActionRegistryProvider>,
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
  },
};

const LOADING_ACCESS: McpServerLoad<McpServerAccess> = { kind: "loading" };
const EMPTY_ACCESS: McpServerLoad<McpServerAccess> = { kind: "ready", value: { credentials: [] } };

const TOKENS_OFF = fakeStatus({ auth: { bearerTokens: false, defaultPermissions: [] } });

describe("access", () => {
  it("lists each token with its access while tokens are required", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={fakeStatus()} access={LISTED_ACCESS} />);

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
    mount(<AccessSection model={model} status={fakeStatus()} access={LOADING_ACCESS} />);
    expect(byTestId("mcp-server-access-loading").textContent).toContain("Loading...");
  });

  it("shows an empty list before the first token", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={fakeStatus()} access={EMPTY_ACCESS} />);
    expect(byTestId("mcp-server-credentials").textContent).toBe("No tokens yet.");
  });

  it("with tokens off, says every app gets the default access and keeps tokens revocable", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={TOKENS_OFF} access={LISTED_ACCESS} />);

    expect(byTestId("mcp-server-no-auth-warning").textContent).toContain(
      "Every app that can reach an MCP URL gets the default access below, with or without a token.",
    );
    expect(byTestId("mcp-server-default-access").textContent).toContain("None (no tools)");
    expect(document.querySelector('[data-testid="mcp-server-create-token"]')).toBeNull();
    expect(byTestId("mcp-server-revoke-cred-1")).toBeTruthy();
  });

  it("with tokens off and none issued, shows no token list", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={TOKENS_OFF} access={EMPTY_ACCESS} />);
    expect(document.querySelector('[data-testid="mcp-server-credentials"]')).toBeNull();
  });

  it("turns tokens off from the switch when no tunnel is configured", async () => {
    const { model, calls } = recordingModel();
    mount(<AccessSection model={model} status={fakeStatus()} access={EMPTY_ACCESS} />);
    await act(async () => {
      byTestId("mcp-server-auth-bearer").querySelector<HTMLElement>('[role="switch"]')?.click();
    });
    expect(calls).toEqual([{ configure: { auth: { bearerTokens: false } } }]);
  });

  it("locks Require tokens on while a tunnel is configured", async () => {
    const { model, calls } = recordingModel();
    mount(
      <AccessSection
        model={model}
        status={fakeTunnelStatus("https://abc.tunnel.example")}
        access={EMPTY_ACCESS}
      />,
    );
    const row = byTestId("mcp-server-auth-bearer");
    expect(row.textContent).toContain(
      "Required while a tunnel is configured. Remove the tunnel to turn tokens off.",
    );
    await act(async () => {
      row.querySelector<HTMLElement>('[role="switch"]')?.click();
    });
    expect(calls).toEqual([]);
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
});

describe("server settings", () => {
  it("shows a loading spinner while the host status is loading", () => {
    const { model } = recordingModel();
    mount(<McpServerSettings serverId="srv-1" model={model} />);
    expect(byTestId("mcp-server-loading")).toBeTruthy();
  });

  it("shows live status badge and active URLs without any listen address control", () => {
    const { model } = recordingModel();
    mount(
      <>
        <ServerSection model={model} status={fakeStatus()} />
        <NetworkSection serverId="srv-1" model={model} status={fakeStatus()} />
      </>,
    );

    expect(document.body.textContent).not.toContain("Agent tools are off");
    expect(byTestId("mcp-server-status").textContent).toContain("Listening");
    expect(byTestId("mcp-server-url").textContent).toContain("http://127.0.0.1:6767/mcp");
    expect(document.querySelector('[data-testid="mcp-server-listener"]')).toBeNull();
  });

  it("disables the tunnel picker with an explanation when tokens are off", () => {
    const { model } = recordingModel();
    mount(<NetworkSection serverId="srv-1" model={model} status={TOKENS_OFF} />);

    const tunnelRow = byTestId("mcp-server-tunnel");
    expect(tunnelRow.textContent).toContain("Turn on Require tokens to use a tunnel.");
    const trigger = tunnelRow.querySelector<HTMLElement>('[role="button"]');
    expect(trigger?.getAttribute("aria-disabled")).toBe("true");
  });

  it("shows a saved tunnel provider while stopped and exposes provider load, error, retry, and success", async () => {
    let resolveFirst!: (value: {
      providers: Array<{
        id: string;
        pluginId: string;
        label: string;
        availability: { status: "available" };
      }>;
    }) => void;
    let rejectFirst!: (reason?: unknown) => void;
    let attempt = 0;
    const { model } = recordingModel({
      listTunnelProviders: () => {
        attempt += 1;
        if (attempt === 1) {
          return new Promise((resolve, reject) => {
            resolveFirst = resolve;
            rejectFirst = reject;
          });
        }
        return Promise.resolve({
          providers: [
            {
              id: "cloudflare",
              pluginId: "cloudflare",
              label: "Cloudflare Tunnel",
              availability: { status: "available" },
            },
          ],
        });
      },
    });
    const status = fakeStatus({
      enabled: false,
      tunnel: {
        providerId: "cloudflare",
        state: "closed",
        url: null,
        stability: null,
        detail: null,
        error: null,
      },
      mcpUrls: [],
    });

    mount(<NetworkSection serverId="srv-1" model={model} status={status} />);

    // Loading state still shows the saved provider ID instead of falling back to "None".
    expect(byTestId("mcp-server-tunnel").textContent).toContain("cloudflare");
    expect(byTestId("mcp-server-tunnel").textContent).toContain("Loading tunnel providers…");

    // Provider fetch error surfaces an inline alert with Retry.
    await vi.waitFor(() => expect(attempt).toBe(1));
    void resolveFirst;
    await act(async () => {
      rejectFirst(new Error("Plugin host unreachable"));
    });
    await vi.waitFor(() => {
      expect(byTestId("mcp-server-tunnel-error").textContent).toContain(
        "Could not load tunnel providers: Plugin host unreachable",
      );
    });

    // Retrying resolves to the provider label and shows that the saved tunnel opens on enable.
    await press("mcp-server-tunnel-retry");
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="mcp-server-tunnel-error"]')).toBeNull();
      expect(byTestId("mcp-server-tunnel").textContent).toContain("Cloudflare Tunnel");
      expect(byTestId("mcp-server-tunnel").textContent).toContain(
        "Stopped. Opens when MCP Server is enabled.",
      );
    });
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
    mount(<ConnectAppSteps model={model} status={fakeStatus()} app={connectApp("claude-code")} />);
    expect(byTestId("mcp-server-connect-snippet").textContent).toContain("Bearer <token>");

    await press("mcp-server-token-create");
    expect(byTestId("mcp-server-connect-snippet").textContent).toBe(
      "claude mcp add --transport http paseo http://127.0.0.1:6767/mcp --header 'Authorization: Bearer pmcp_0123456789abcdef_secret'",
    );
  });

  it("with tokens off, warns and offers no token", () => {
    const { model } = recordingModel();
    mount(<ConnectAppSteps model={model} status={TOKENS_OFF} app={connectApp("codex")} />);
    expect(byTestId("mcp-server-connect-no-auth")).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-server-token-create"]')).toBeNull();
    expect(byTestId("mcp-server-connect-snippet").textContent).toBe(
      "codex mcp add paseo --url http://127.0.0.1:6767/mcp",
    );
  });
});
