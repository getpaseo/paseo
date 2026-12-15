import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonPermission, McpServerStatus } from "@getpaseo/protocol/messages";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { AccessSection } from "./access-section";
import { ConnectAppSteps } from "./connect-app-sheet";
import { CONNECT_APPS } from "./connect-apps";
import { ApprovalSheet } from "./approval-prompt";
import { ApprovalCodeSheet, TokenCreator } from "./grant-sheets";
import { useMcpServer } from "./host";
import {
  createMcpServerModel,
  type McpServerAccess,
  type McpServerClient,
  type McpServerConfigPatch,
  type McpServerLoad,
  type McpServerModel,
} from "./model";
import { NetworkSection, ServerSection } from "./server-section";
import { McpServerSettings } from "./settings-page";
import { fakeApproval, fakeCredential, fakeStatus, fakeTunnelStatus } from "./test-fixtures";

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
    approvals: [],
  },
};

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
      "Every app that can reach an MCP URL gets the default access below.",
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
      "Required while a tunnel is configured. Turn on the other option or remove the tunnel first.",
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

  it("turns sign-in on from its own switch, and hides it on a host from before sign-in", async () => {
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

  it("with only sign-in on, lists signed-in apps and waiting sign-ins, and offers an approval code", async () => {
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
    expect(byTestId("mcp-server-create-code")).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-server-create-token"]')).toBeNull();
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

  it("disables the tunnel picker with an explanation when tokens and sign-in are off", () => {
    const { model } = recordingModel();
    mount(<NetworkSection serverId="srv-1" model={model} status={ALL_OFF} />);

    const tunnelRow = byTestId("mcp-server-tunnel");
    expect(tunnelRow.textContent).toContain(
      "Turn on Require tokens or Let apps sign in to use a tunnel.",
    );
    const trigger = tunnelRow.querySelector<HTMLElement>('[role="button"]');
    expect(trigger?.getAttribute("aria-disabled")).toBe("true");

    // Sign-in alone is enough for a tunnel.
    mount(<NetworkSection serverId="srv-1" model={model} status={SIGN_IN_ONLY} />);
    expect(byTestId("mcp-server-tunnel").textContent).not.toContain("Turn on Require tokens");
    expect(
      byTestId("mcp-server-tunnel")
        .querySelector<HTMLElement>('[role="button"]')
        ?.getAttribute("aria-disabled"),
    ).not.toBe("true");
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
  });

  it("tells the owner what Claude needs before it can connect", () => {
    const { model } = recordingModel();
    mount(
      <ConnectAppSteps model={model} status={BOTH_ON} signInSupported app={connectApp("claude")} />,
    );
    expect(byTestId("mcp-server-connect-needs-public").textContent).toContain(
      "Claude connects from the internet. Choose a tunnel or set a public URL first.",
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
      "ChatGPT cannot send a token. Turn on Let apps sign in first.",
    );
  });
});
