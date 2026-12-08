import React, { act } from "react";
import type { Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { afterEach, describe, expect, it } from "vitest";
import type { DaemonPermission, ExternalMcpAccess } from "@getpaseo/protocol/messages";
import { ToastProvider } from "@/contexts/toast-context";
import { createRegistriesRoot } from "@/core-actions/testing";
import { i18n } from "@/i18n/i18next";
import { AccessSection } from "./access-section";
import { ApprovalSheet } from "./approval-prompt";
import { TokenCreator } from "./grant-sheets";
import { ServerSection } from "./server-section";
import {
  createExternalMcpModel,
  type ExternalMcpClient,
  type ExternalMcpLoad,
  type ExternalMcpModel,
} from "./model";
import { fakeApproval, fakeCredential, fakeStatus } from "./test-fixtures";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

/** A host that answers every call and records what Paseo asked it to do. */
function recordingModel(): { model: ExternalMcpModel; calls: unknown[] } {
  const calls: unknown[] = [];
  // The tests hand the sections their state directly, so subscriptions never deliver.
  const observation = () => ({
    subscribe: () => () => {},
    release: async () => {},
  });
  const client: ExternalMcpClient = {
    getLastServerInfoMessage: () => ({ features: { externalMcp: true } }),
    observeExternalMcpStatus: observation,
    observeExternalMcpAccess: observation,
    configureExternalMcp: async () => fakeStatus(),
    listTunnelProviders: async () => ({ providers: [] }),
    createExternalMcpToken: async (input: { label: string; permissions: DaemonPermission[] }) => {
      calls.push({ createToken: input });
      return {
        credential: fakeCredential({ label: input.label, authKind: "token" }),
        token: "pmcp_0123456789abcdef_secret",
      };
    },
    revokeExternalMcpCredential: async () => true,
    decideExternalMcpApproval: async (input) => {
      calls.push(input);
    },
    createExternalMcpApprovalCode: async () => ({ code: "ABCDE-FGHJK", expiresAt: "" }),
  };
  const model = createExternalMcpModel({ getClient: () => client, subscribe: () => () => {} });
  // Subscribing connects the model to the host, which commands need.
  model.subscribe(() => {});
  return { model, calls };
}

function mount(node: React.ReactNode) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
  const queryClient = new QueryClient();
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
    expect(byTestId("external-mcp-approval-redirect").textContent).toBe("app.example");
    expect(byTestId("external-mcp-approval-code").textContent).toBe("123-456");
    expect(document.body.textContent).toContain("Sees hosts, workspaces, and agents.");

    await press("external-mcp-approval-preset-orchestrate");
    expect(document.body.textContent).toContain("Also starts agents and sends them prompts.");
    await press("external-mcp-approval-approve");

    expect(calls).toEqual([
      {
        approvalId: "a1",
        decision: "approve",
        permissions: ["daemon.read", "workspace.read", "workspace.write"],
      },
    ]);
  });

  it("opens without moving focus to Close, so keys typed elsewhere cannot dismiss it", async () => {
    const { model } = recordingModel();
    mount(<ApprovalSheet model={model} approval={fakeApproval("a3")} hostLabel="Studio Mac" />);
    // The sheet places focus on the next animation frame.
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(resolve));
    });

    const focused = document.activeElement;
    expect(focused?.getAttribute("role")).toBe("dialog");
    expect(focused?.contains(byTestId("external-mcp-approval-code"))).toBe(true);
  });

  it("denies without granting anything", async () => {
    const { model, calls } = recordingModel();
    mount(<ApprovalSheet model={model} approval={fakeApproval("a2")} hostLabel="Studio Mac" />);
    await press("external-mcp-approval-deny");
    expect(calls).toEqual([{ approvalId: "a2", decision: "deny" }]);
  });
});

const LISTED_ACCESS: ExternalMcpLoad<ExternalMcpAccess> = {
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

const EMPTY_ACCESS: ExternalMcpLoad<ExternalMcpAccess> = {
  kind: "ready",
  value: { approvals: [], credentials: [] },
};

describe("connected apps", () => {
  it("lists each app with how it signed in, its access, and its use", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} access={LISTED_ACCESS} />);

    expect(byTestId("external-mcp-pending-waiting").textContent).toContain("App waiting");
    expect(byTestId("external-mcp-credential-cred-1").textContent).toContain(
      "Signed in · claude.ai · Read-only · Never used",
    );
    expect(byTestId("external-mcp-credential-cred-2").textContent).toContain(
      "Token · Orchestrate · Never used",
    );
  });

  it("shows an empty list before any app connects", () => {
    const { model } = recordingModel();
    mount(<AccessSection model={model} access={EMPTY_ACCESS} />);
    expect(byTestId("external-mcp-credentials").textContent).toBe("No apps connected yet.");
  });
});

describe("tokens", () => {
  it("creates a read-only token and shows it once with a warning to copy it", async () => {
    const { model, calls } = recordingModel();
    mount(<TokenCreator model={model} defaultName="Poke" />);
    await press("external-mcp-token-create");

    expect(calls).toEqual([
      { createToken: { label: "Poke", permissions: ["daemon.read", "workspace.read"] } },
    ]);
    expect(byTestId("external-mcp-token-value").textContent).toBe("pmcp_0123456789abcdef_secret");
    expect(document.body.textContent).toContain("Copy this token now.");
    expect(document.querySelector('[data-testid="external-mcp-token-create"]')).toBeNull();
  });
});

describe("server settings", () => {
  it("warns that apps see no tools while agent tools are off, and shows a listener error", () => {
    const { model } = recordingModel();
    mount(
      <ServerSection
        serverId="srv"
        model={model}
        status={fakeStatus({
          toolsEnabled: false,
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

    expect(byTestId("external-mcp-tools-off").textContent).toContain("Agent tools are off");
    expect(byTestId("external-mcp-listener").textContent).toContain(
      "The listener could not start: Port 6770 is in use",
    );
    expect(byTestId("external-mcp-listener").textContent).toContain("0.0.0.0:6770");
  });
});
