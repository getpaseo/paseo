import { i18n } from "@/i18n/i18next";
import React, { act } from "react";
import type { Root } from "react-dom/client";
import { createRegistriesRoot } from "@/core-actions/testing";
import { View } from "react-native";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { page } from "vitest/browser";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import type { WorkspaceScriptActions } from "./use-workspace-script-actions";
import { WorkspaceScriptsButton } from "./workspace-scripts-button";

// Initializes translations, so rows render their English labels.
void i18n;

// App sources compile against the classic JSX runtime, which expects React on the global.
beforeEach(() => vi.stubGlobal("React", React));

/**
 * The tunnel is an address of its service, so its row sits on the host rail with
 * `localhost:<port>`: same text edge, same action column, same pitch. A real browser, because
 * the claim is about where things land on screen.
 */

const PORT = 57483;
const LOCAL_LABEL = `localhost:${PORT}`;
const TUNNEL_HOST = "cool-breeze-demo.trycloudflare.com";
const AT_HEADER_RIGHT = { position: "absolute", top: 8, right: 8 } as const;
/** Past the menu's first placement. */
const PLACED_MS = 400;

const PROVIDERS: TunnelProviderInfo[] = [
  {
    id: "cloudflare-tunnel",
    pluginId: "cloudflared-tunnel",
    label: "Cloudflare Tunnel",
    description: "Expose local HTTP targets with Cloudflare quick tunnels.",
    availability: { status: "available" },
  },
  {
    id: "tailscale-funnel",
    pluginId: "tailscale-funnel",
    label: "Tailscale Funnel",
    availability: {
      status: "unavailable",
      reason: "Tailscale is not connected (state: NeedsLogin).",
      fixHint: "Run `tailscale up` and sign in to your tailnet.",
    },
  },
];

function noop() {}

function service(tunnel: WorkspaceScriptPayload["tunnel"]): WorkspaceScriptPayload {
  return {
    scriptName: "web",
    type: "service",
    hostname: "web",
    port: PORT,
    localProxyUrl: null,
    publicProxyUrl: null,
    proxyUrl: null,
    tunnel,
    lifecycle: "running",
    health: "healthy",
    exitCode: null,
    terminalId: null,
  } as WorkspaceScriptPayload;
}

const ACTIONS: WorkspaceScriptActions = {
  start: noop,
  stop: noop,
  restart: noop,
  copyUrl: noop,
  resolveLocalLink: () => ({ url: `http://localhost:${PORT}`, label: LOCAL_LABEL }),
  isStartPending: false,
  isStopPending: false,
  supportsTunnels: true,
  tunnelProviders: PROVIDERS,
  tunnelProvidersStatus: "ready",
  tunnelProvidersError: null,
  loadTunnelProviders: noop,
  openTunnel: noop,
  closeTunnel: noop,
  isOpeningTunnel: () => false,
  isClosingTunnel: () => false,
  getTunnelError: () => null,
  getTunnelProviderLabel: (id) => PROVIDERS.find((provider) => provider.id === id)?.label ?? id,
};

let root: Root | null = null;
let container: HTMLDivElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  container?.remove();
  root = null;
  container = null;
});

function wait(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

async function openScriptsMenu(script: WorkspaceScriptPayload): Promise<void> {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRegistriesRoot(container);
  act(() =>
    root?.render(
      <View style={AT_HEADER_RIGHT}>
        <WorkspaceScriptsButton
          serverId="host"
          workspaceId="ws"
          actions={ACTIONS}
          scripts={[script]}
        />
      </View>,
    ),
  );
  act(() => element("workspace-scripts-button").click());
  await wait(PLACED_MS);
}

function element(testID: string): HTMLElement {
  const found = document.querySelector(`[data-testid="${testID}"]`);
  if (!(found instanceof HTMLElement)) throw new Error(`${testID} did not render`);
  return found;
}

/** The innermost element showing exactly this text. */
function text(label: string): DOMRect {
  const found = Array.from(document.querySelectorAll<HTMLElement>("div, span")).find(
    (node) => node.textContent === label && node.children.length === 0,
  );
  if (!found) throw new Error(`"${label}" did not render`);
  return found.getBoundingClientRect();
}

/** Icons are stubbed to nothing here, so a row action is measured by its button box. */
function actionColumn(testID: string): DOMRect {
  return element(testID).getBoundingClientRect();
}

/** The chevron's box, the last thing in the Tunnel row. */
function chevronColumn(testID: string): DOMRect {
  const chevron = element(testID).lastElementChild;
  if (!chevron) throw new Error(`${testID} has no chevron`);
  return chevron.getBoundingClientRect();
}

function centerX(rect: DOMRect): number {
  return rect.left + rect.width / 2;
}

describe("Scripts menu tunnel rows", () => {
  beforeEach(async () => {
    await page.viewport(1280, 800);
  });

  it("puts Tunnel › on the host rail under localhost", async () => {
    await openScriptsMenu(service(null));

    const local = text(LOCAL_LABEL);
    const tunnel = text("Tunnel");
    expect(tunnel.left).toBeCloseTo(local.left, 0);
    expect(tunnel.top).toBeGreaterThan(local.bottom);
    expect(centerX(chevronColumn("workspace-scripts-tunnel-web"))).toBeCloseTo(
      centerX(actionColumn("workspace-scripts-copy-web")),
      0,
    );
    expect(element("workspace-scripts-tunnel-web").getBoundingClientRect().height).toBeCloseTo(
      element("workspace-scripts-copy-web").parentElement!.getBoundingClientRect().height,
      0,
    );
  });

  it("opens the provider picker beside the menu, not over it", async () => {
    await openScriptsMenu(service(null));
    act(() => element("workspace-scripts-tunnel-web").click());
    await wait(PLACED_MS);

    const menu = element("workspace-scripts-menu").getBoundingClientRect();
    const picker = element("workspace-scripts-menu-workspace-scripts-tunnel/web");
    expect(picker.getBoundingClientRect().right).toBeLessThanOrEqual(menu.left + 12);
    expect(picker.textContent).toContain("Cloudflare Tunnel");
    expect(picker.textContent).not.toContain("quick tunnels");
    expect(picker.textContent).not.toContain("NeedsLogin");
  });

  it("shows a ready tunnel as one host row with its actions on the right rail", async () => {
    await openScriptsMenu(
      service({
        exposureId: "service:workspace-1:web",
        providerId: "cloudflare-tunnel",
        state: "ready",
        url: `https://${TUNNEL_HOST}`,
        stability: "ephemeral",
        detail: null,
        error: null,
      }),
    );

    const local = text(LOCAL_LABEL);
    const host = text(TUNNEL_HOST);
    expect(host.left).toBeCloseTo(local.left, 0);
    expect(centerX(actionColumn("workspace-scripts-tunnel-stop-web"))).toBeCloseTo(
      centerX(actionColumn("workspace-scripts-copy-web")),
      0,
    );
    expect(element("workspace-scripts-tunnel-active-web").textContent).not.toContain(
      "Temporary URL",
    );
  });
});
