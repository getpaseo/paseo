import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaemonPermission, McpServerAccess } from "@getpaseo/protocol/messages";
import { ToastProvider } from "@/contexts/toast-context";
import { i18n } from "@/i18n/i18next";
import { AccessSection } from "./access-section";
import { ApprovalSheet } from "./approval-prompt";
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
        credential: fakeCredential({ label: input.label, authKind: "token" }),
        token: "pmcp_0123456789abcdef_secret",
      };
    },
    revokeMcpServerCredential: async () => true,
    decideMcpServerApproval: async (input) => {
      calls.push(input);
    },
    createMcpServerApprovalCode: async () => ({ code: "ABCDE-FGHJK", expiresAt: "" }),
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
  act(() => {
    root?.render(
      <QueryClientProvider client={queryClient}>
        <I18nextProvider i18n={i18n}>
          <ToastProvider>{node}</ToastProvider>
        </I18nextProvider>
      </QueryClientProvider>,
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

describe("sign-in approval", () => {
  it("shows the app, where it returns, and the code, then approves with the chosen access", async () => {
    const { model, calls } = recordingModel();
    mount(<ApprovalSheet model={model} approval={fakeApproval("a1")} hostLabel="Studio Mac" />);

    expect(document.body.textContent).toContain("App a1 wants to use Paseo tools on Studio Mac.");
    expect(byTestId("mcp-server-approval-redirect").textContent).toBe("app.example");
    expect(byTestId("mcp-server-approval-code").textContent).toBe("123-456");
    expect(document.body.textContent).toContain("Sees hosts, workspaces, and agents.");

    await press("mcp-server-approval-preset-orchestrate");
    expect(document.body.textContent).toContain("Also starts agents and sends them prompts.");
    await press("mcp-server-approval-approve");

    expect(calls).toEqual([
      {
        approvalId: "a1",
        decision: "approve",
        permissions: ["daemon.read", "workspace.read", "workspace.write"],
      },
    ]);
  });

  it("denies without granting anything", async () => {
    const { model, calls } = recordingModel();
    mount(<ApprovalSheet model={model} approval={fakeApproval("a2")} hostLabel="Studio Mac" />);
    await press("mcp-server-approval-deny");
    expect(calls).toEqual([{ approvalId: "a2", decision: "deny" }]);
  });

  it("focuses the dialog rather than the top-right close button when opening", async () => {
    const { model } = recordingModel();
    mount(<ApprovalSheet model={model} approval={fakeApproval("a3")} hostLabel="Studio Mac" />);
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    const dialog = document.querySelector('[role="dialog"]');
    const closeButton = document.querySelector('[aria-label="Close"]');
    expect(dialog).toBeTruthy();
    expect(closeButton).toBeTruthy();
    expect(document.activeElement).toBe(dialog);
    expect(document.activeElement).not.toBe(closeButton);
  });
});

const LISTED_ACCESS: McpServerLoad<McpServerAccess> = {
  kind: "ready",
  value: {
    approvals: [fakeApproval("waiting")],
    credentials: [
      fakeCredential(),
      fakeCredential({
        id: "cred-2",
        label: "Build bot",
        authKind: "token",
        redirectHost: null,
        permissions: ["daemon.read", "workspace.read", "workspace.write"],
      }),
    ],
  },
};

const EMPTY_ACCESS: McpServerLoad<McpServerAccess> = {
  kind: "ready",
  value: { approvals: [], credentials: [] },
};

describe("authentication and connected access", () => {
  it("lists connected clients, tokens, and pending approvals when OAuth and Bearer are enabled", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={fakeStatus()} access={LISTED_ACCESS} />);

    expect(byTestId("mcp-server-pending-waiting").textContent).toContain("App waiting");
    expect(byTestId("mcp-server-credential-cred-1").textContent).toContain(
      "Signed in · claude.ai · Read-only · Never used",
    );
    expect(byTestId("mcp-server-credential-cred-2").textContent).toContain(
      "Token · Orchestrate · Never used",
    );
    expect(byTestId("mcp-server-create-token")).toBeTruthy();
    expect(byTestId("mcp-server-create-code")).toBeTruthy();
  });

  it("hides token creation when Bearer tokens are off and hides approval code when OAuth is off", () => {
    const { model } = recordingModel();
    mount(
      <AccessSection
        model={model}
        status={fakeStatus({ auth: { oauth: true, bearerTokens: false, defaultPermissions: [] } })}
        access={EMPTY_ACCESS}
      />,
    );
    expect(document.querySelector('[data-testid="mcp-server-create-token"]')).toBeNull();
    expect(byTestId("mcp-server-create-code")).toBeTruthy();

    mount(
      <AccessSection
        model={model}
        status={fakeStatus({ auth: { oauth: false, bearerTokens: true, defaultPermissions: [] } })}
        access={EMPTY_ACCESS}
      />,
    );
    expect(byTestId("mcp-server-create-token")).toBeTruthy();
    expect(document.querySelector('[data-testid="mcp-server-create-code"]')).toBeNull();
  });

  it("shows an unauthenticated warning and default access selector when both OAuth and Bearer are off", () => {
    const { model } = recordingModel();
    mount(
      <AccessSection
        model={model}
        status={fakeStatus({ auth: { oauth: false, bearerTokens: false, defaultPermissions: [] } })}
        access={EMPTY_ACCESS}
      />,
    );
    expect(byTestId("mcp-server-no-auth-warning").textContent).toContain("Authentication is off");
    expect(byTestId("mcp-server-default-access").textContent).toContain("None (no tools)");
    expect(document.querySelector('[data-testid="mcp-server-create-token"]')).toBeNull();
    expect(document.querySelector('[data-testid="mcp-server-create-code"]')).toBeNull();
  });

  it("shows an empty list before any app connects", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} status={fakeStatus()} access={EMPTY_ACCESS} />);
    expect(byTestId("mcp-server-credentials").textContent).toBe("No apps or tokens yet.");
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
  it("shows listener status and listener errors without any agent-tools-off banner", () => {
    const { model } = recordingModel();
    mount(
      <ServerSection
        model={model}
        status={fakeStatus({
          listener: {
            host: "0.0.0.0",
            port: 6770,
            state: "error",
            url: null,
            error: "Port 6770 is in use",
          },
          mcpUrls: [],
        })}
      />,
    );

    expect(document.body.textContent).not.toContain("Agent tools are off");
    expect(byTestId("mcp-server-listener-status").textContent).toContain("Error");
    expect(byTestId("mcp-server-listener-error").textContent).toContain("Port 6770 is in use");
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
      listener: { host: "127.0.0.1", port: 6770, state: "stopped", url: null, error: null },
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

describe("setup guides", () => {
  it("shows OAuth 2.1 steps for Poke, Grok Bot, and OpenClaw without requiring a token", () => {
    const { model } = recordingModel();
    const status = fakeTunnelStatus("https://abc.tunnel.example");
    for (const id of ["poke", "grok", "openclaw"] as const) {
      const app = CONNECT_APPS.find((entry) => entry.id === id)!;
      mount(<ConnectAppSteps model={model} status={status} app={app} />);
      expect(document.querySelector('[data-testid="mcp-server-token-create"]')).toBeNull();
      expect(document.body.textContent).toMatch(/approve the sign-in in Paseo/i);
    }
  });
});
