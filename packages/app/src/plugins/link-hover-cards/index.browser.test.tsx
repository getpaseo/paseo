import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { I18nextProvider } from "react-i18next";
import { preloadMarkdownParser } from "react-native-enriched-markdown";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type MockInstance,
} from "vitest";
import { page, userEvent } from "vitest/browser";
import type { PluginLinkHoverCardProps } from "@getpaseo/plugin/client";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ForgeShorthandProvider } from "@/git/forge-shorthand";
import {
  PointerCapabilitiesProvider,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";
import { i18n } from "@/i18n/i18next";
import { useSessionStore } from "@/stores/session-store";
import { catalogFixture } from "../catalog-fixture";
import { agent, workspace } from "../client-state/fixtures";
import { pluginExecutionApprovals } from "../execution-approval";
import { PluginMarkdownSurface, PluginMarkdownWorkspaceMatchers } from "../markdown-surface";
import { PluginNavigateProvider, type PluginNavigationRoute } from "../navigation";
import { PluginPopoverContent } from "../popover";
import { pluginRegistry } from "../registry";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const HOSTS = ["host-a", "host-b"];
const HOVER_DELAY_MS = 400;
const CARD = '[data-testid="plugin-card"]';
const CARD_FRAME = '[data-testid="plugin-link-hover-card"]';
const CARD_ACTION = '[data-testid="plugin-card-action"]';
const TOOLTIP_FALLBACK = '[data-testid="link-hover-card-tooltip"]';
const TOAST = { show: () => () => {}, copied: () => {}, error: () => {} };
const ACTION_SCOPES = createActionScopeStore();
const ACTIONS = createActionRegistry({ scopes: ACTION_SCOPES });
const FORGE_WEB = { host: "github.com", referenceRepository: "paseo-app/paseo" };
const TOUCH_CAPABILITIES = { finePointer: false, touchScreen: true };
const TOUCH_POINTER: PointerCapabilitiesSource = {
  getSnapshot: () => TOUCH_CAPABILITIES,
  subscribe: () => () => {},
  hasTouchPrimaryPointer: () => true,
};

interface CardSpec {
  id: string;
  pattern: string;
  /** The card throws for an address that ends with this. */
  throwsOn?: string;
  /** A disabled button comes before the card's button. */
  disabledFirst?: boolean;
  /** The card has no control. */
  textOnly?: boolean;
}

let root: Root;
let container: HTMLDivElement;
let cardProps: PluginLinkHoverCardProps[];
let cardActions: string[];
let warn: MockInstance<typeof console.warn>;
let steps: unknown[];

/**
 * Moves the mouse off the text. The page keeps it where an earlier test file left it, and Chromium
 * hovers whatever renders underneath, which would open a card nobody asked for.
 */
async function parkPointer(): Promise<void> {
  const spot = document.createElement("div");
  spot.style.cssText = "position:fixed;left:0;top:300px;width:10px;height:10px";
  document.body.append(spot);
  await userEvent.hover(spot);
  spot.remove();
}

beforeEach(async () => {
  await parkPointer();
  vi.stubGlobal("React", React);
  cardProps = [];
  cardActions = [];
  steps = [];
  vi.stubGlobal("__cardProps", cardProps);
  vi.stubGlobal("__cardActions", cardActions);
  warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  // React reports a render error a boundary caught.
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await i18n.changeLanguage("en");
  await preloadMarkdownParser();
  useSessionStore.getState().initializeSession("host-a", null);
  useSessionStore.getState().setWorkspaces("host-a", new Map([[workspace.id, workspace]]));
  useSessionStore
    .getState()
    .setAgents("host-a", new Map([[agent.id, { ...agent, serverId: "host-a" }]]));
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  vi.useRealTimers();
  act(() => root.unmount());
  container.remove();
  act(() => {
    for (const serverId of HOSTS) pluginRegistry.removeHost(serverId);
  });
  useSessionStore.setState({ sessions: {} });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

/** A plugin that registers each card in order. A card draws its plugin and id as text. */
function bundle(pluginId: string, cards: CardSpec[]): string {
  const registrations = cards.map(
    (card) => `plugin.addLinkHoverCard({
      id: ${JSON.stringify(card.id)},
      pattern: new RegExp(${JSON.stringify(card.pattern)}),
      Card: function(props) {
        globalThis.__cardProps.push(props);
        ${card.throwsOn ? `if (props.href.endsWith(${JSON.stringify(card.throwsOn)})) throw new Error("Card exploded");` : ""}
        return React.createElement("div", { style: { padding: 12, width: 180 } },
          React.createElement("div", { "data-testid": "plugin-card" },
            ${JSON.stringify(`${pluginId}/${card.id}`)}),
          ${card.disabledFirst ? 'React.createElement("button", { disabled: true }, "Off"),' : ""}
          ${
            card.textOnly
              ? "null"
              : `React.createElement("button", {
            "data-testid": "plugin-card-action",
            onClick: function() { globalThis.__cardActions.push(props.href); }
          }, "Act")`
          });
      }
    });`,
  );
  return `(function() {
    return { default: function(plugin) {
      ${registrations.join("\n")}
      plugin.addScreen({ id: "incident", title: "Incident", Component() { return null; } });
      return function() {};
    } };
  })`;
}

/** Publishes the host's plugins through the app's registry, evaluating each bundle. */
function install(serverId: string, plugins: Record<string, CardSpec[]>): void {
  act(() => {
    for (const id of Object.keys(plugins)) {
      pluginExecutionApprovals.setDecision(serverId, id, "approved");
    }
    pluginRegistry.installCatalog(
      serverId,
      Object.entries(plugins).map(([id, cards]) =>
        catalogFixture({
          id,
          requirements: { paseo: ">=0.8.0" },
          clientBundle: bundle(id, cards),
        }),
      ),
      { audio: { play: async () => 0 } },
    );
  });
}

function render(node: ReactNode): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  act(() =>
    root.render(
      <QueryClientProvider client={client}>
        <I18nextProvider i18n={i18n}>
          <ToastApiProvider api={TOAST}>
            <ActionRegistryProvider actions={ACTIONS} scopes={ACTION_SCOPES}>
              {node}
            </ActionRegistryProvider>
          </ToastApiProvider>
        </I18nextProvider>
      </QueryClientProvider>,
    ),
  );
}

function renderOnHost(text: string): void {
  render(
    <ForgeShorthandProvider
      forge="github"
      remoteUrl="https://github.com/paseo-app/paseo.git"
      forgeWeb={FORGE_WEB}
    >
      <PluginMarkdownSurface serverId="host-a">
        <MarkdownRenderer text={text} serverId="host-a" />
      </PluginMarkdownSurface>
    </ForgeShorthandProvider>,
  );
}

function link(label: string): HTMLAnchorElement {
  const found = Array.from(container.querySelectorAll("a")).find(
    (anchor) => anchor.textContent === label,
  );
  if (!found) throw new Error(`Expected a link reading ${label}`);
  return found;
}

/** Whether each keydown that reached the window was left for the page to handle. */
function recordKeydowns(): boolean[] {
  const prevented: boolean[] = [];
  const record = (event: KeyboardEvent) => prevented.push(event.defaultPrevented);
  window.addEventListener("keydown", record);
  onTestFinished(() => window.removeEventListener("keydown", record));
  return prevented;
}

function openedUrls(open: MockInstance<typeof window.open>): string[] {
  return open.mock.calls.map(([url]) => String(url));
}

const card = () => document.querySelector<HTMLElement>(CARD);
const cardAction = () => document.querySelector<HTMLElement>(CARD_ACTION);
const tooltipFallback = () => document.querySelector<HTMLElement>(TOOLTIP_FALLBACK);
const recordRoute = (route: PluginNavigationRoute) => steps.push(route);
const closePopover = () => steps.push("close popover");
const warnedCardFailed = () =>
  warn.mock.calls.some(([message]) => /Link hover card render failed/.test(message));
const elapse = (ms: number) => act(() => vi.advanceTimersByTime(ms));

/** Rests the pointer on a link for as long as the card takes to open. */
async function hoverUntilOpen(label: string): Promise<void> {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await act(() => userEvent.hover(link(label)));
  await elapse(HOVER_DELAY_MS);
}

const ISSUES: CardSpec = { id: "issue", pattern: "example\\.com/issues/" };

describe("plugin link hover cards", () => {
  it("draws the card instead of the tooltip once the pointer has rested on the link", async () => {
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await act(() => userEvent.hover(link("the issue")));
    await elapse(HOVER_DELAY_MS - 1);
    expect(card()).toBeNull();
    await elapse(1);

    expect(card()?.textContent).toBe("tracker/issue");
    expect(document.querySelector(CARD_FRAME)).not.toBeNull();
    expect(document.querySelector('[role="tooltip"]')).toBeNull();
  });

  it("opens nothing when the pointer leaves before the delay", async () => {
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await act(() => userEvent.hover(link("the issue")));
    await elapse(HOVER_DELAY_MS / 2);
    await act(() => userEvent.unhover(link("the issue")));
    await elapse(HOVER_DELAY_MS * 2);

    expect(card()).toBeNull();
  });

  it("keeps the card open while the pointer moves from the link onto it", async () => {
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    await hoverUntilOpen("the issue");
    const open = card();
    if (!open) throw new Error("Expected the card to be open");

    await act(() => userEvent.hover(open));
    await elapse(1000);
    expect(card()).toBe(open);
    const action = cardAction();
    if (!action) throw new Error("Expected the card's button");
    await act(() => userEvent.click(action));
    expect(cardActions).toEqual(["https://example.com/issues/7"]);

    await act(() => parkPointer());
    await elapse(1000);
    await expect.poll(card).toBeNull();
  });

  it("hands the card the link's address, the host and the place the message is in", async () => {
    install("host-a", { tracker: [ISSUES] });
    render(
      <PluginMarkdownSurface serverId="host-a" workspaceId={workspace.id} agentId={agent.id}>
        <MarkdownRenderer text="See [the issue](https://example.com/issues/7)." serverId="host-a" />
      </PluginMarkdownSurface>,
    );

    await hoverUntilOpen("the issue");

    expect(cardProps).toHaveLength(1);
    expect(cardProps[0]).toMatchObject({
      href: "https://example.com/issues/7",
      host: { id: "host-a" },
      context: "agent",
      workspaceId: workspace.id,
      agentId: agent.id,
    });
    expect(cardProps[0].theme).toBeDefined();
    expect(cardProps[0].layout).toBeDefined();
    expect(typeof cardProps[0].openScreen).toBe("function");
    // Live data comes from hooks, not from snapshots that go stale while the card is open.
    for (const stale of ["workspace", "agent", "paseo", "openSurface"]) {
      expect(cardProps[0]).not.toHaveProperty(stale);
    }
  });

  it("is global for Markdown outside a workspace", async () => {
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");

    await hoverUntilOpen("the issue");

    expect(cardProps[0]).toMatchObject({ context: "global" });
  });

  it("closes the popover the link is in before a card opens a screen over it", async () => {
    install("host-a", { tracker: [ISSUES] });
    render(
      <CoreRegistriesProvider>
        <PluginNavigateProvider navigate={recordRoute}>
          <PluginMarkdownSurface serverId="host-a">
            <PluginPopoverContent leave={closePopover}>
              <MarkdownRenderer
                text="See [the issue](https://example.com/issues/7)."
                serverId="host-a"
              />
            </PluginPopoverContent>
          </PluginMarkdownSurface>
        </PluginNavigateProvider>
      </CoreRegistriesProvider>,
    );
    await hoverUntilOpen("the issue");
    expect(steps).toEqual([]);

    act(() => cardProps[0].openScreen({ screenId: "incident" }));

    expect(steps).toEqual(["close popover", "/h/host-a/plugin/tracker/surface/incident"]);
  });

  it("keeps the tooltip on a link no card matches", async () => {
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the docs](https://paseo.sh/docs).");

    await page.getByRole("link", { name: "the docs" }).hover();

    await expect.element(page.getByRole("tooltip"), { timeout: 2000 }).toBeVisible();
    expect(card()).toBeNull();
  });

  it("matches a bare address", async () => {
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See https://example.com/issues/7 now.");

    await hoverUntilOpen("https://example.com/issues/7");

    expect(card()?.textContent).toBe("tracker/issue");
    expect(cardProps[0].href).toBe("https://example.com/issues/7");
  });

  it("matches a forge reference by the address it resolves to", async () => {
    install("host-a", {
      tracker: [{ id: "forge", pattern: "github\\.com/paseo-app/paseo/issues/\\d+" }],
    });
    renderOnHost("Fixed in #12.");

    await hoverUntilOpen("#12");

    expect(card()?.textContent).toBe("tracker/forge");
    expect(cardProps[0].href).toBe("https://github.com/paseo-app/paseo/issues/12");
  });

  it("prefers the plugin whose id sorts first, whatever order they were installed in", async () => {
    install("host-a", { zeta: [ISSUES], alpha: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");

    await hoverUntilOpen("the issue");

    expect(card()?.textContent).toBe("alpha/issue");
  });

  it("prefers the card a plugin registered first, then falls through to a later match", async () => {
    install("host-a", {
      tracker: [
        { id: "wiki", pattern: "wiki\\.example\\.com" },
        { id: "broad", pattern: "example\\.com" },
        { id: "narrow", pattern: "example\\.com/issues/" },
      ],
    });
    renderOnHost("See [the issue](https://example.com/issues/7).");

    await hoverUntilOpen("the issue");

    expect(card()?.textContent).toBe("tracker/broad");
  });

  it("keeps the message and the link's focus, and shows the tooltip text, when a card throws", async () => {
    install("host-a", { tracker: [{ id: "boom", pattern: "example\\.com/", throwsOn: "/boom" }] });
    renderOnHost("Before [the crash](https://example.com/boom) after.");

    await userEvent.tab();
    await expect.poll(warnedCardFailed).toBe(true);

    expect(card()).toBeNull();
    expect(container.textContent).toContain("Before the crash after.");
    expect(document.activeElement).toBe(link("the crash"));
    await expect.poll(() => tooltipFallback()?.textContent).toBe("https://example.com/boom");
  });

  it("tries the card again when the same link points somewhere else", async () => {
    install("host-a", { tracker: [{ id: "boom", pattern: "example\\.com/", throwsOn: "/boom" }] });
    renderOnHost("See [the link](https://example.com/boom).");
    await userEvent.tab();
    await expect.poll(tooltipFallback).not.toBeNull();

    renderOnHost("See [the link](https://example.com/fine).");

    await expect.poll(card).not.toBeNull();
    expect(tooltipFallback()).toBeNull();
    expect(cardProps.at(-1)?.href).toBe("https://example.com/fine");
  });

  it("opens for keyboard focus at once, moves into the card with ArrowDown, and Escape gives focus back", async () => {
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");

    await userEvent.tab();
    expect(document.activeElement).toBe(link("the issue"));
    await expect.poll(card).not.toBeNull();

    await userEvent.keyboard("{ArrowDown}");
    await expect.poll(() => document.activeElement).toBe(cardAction());

    await userEvent.keyboard("{Escape}");
    await expect.poll(() => document.activeElement).toBe(link("the issue"));
    await expect.poll(card).toBeNull();
  });

  it("still follows the link on Enter while its card is open", async () => {
    const open = vi.spyOn(window, "open").mockImplementation(() => null);
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    await userEvent.tab();
    await expect.poll(card).not.toBeNull();

    await userEvent.keyboard("{Enter}");

    await expect.poll(() => openedUrls(open)).toEqual(["https://example.com/issues/7"]);
    expect(cardActions).toEqual([]);
    // Following the link with the keyboard puts the card away, as pressing it does.
    await expect.poll(card).toBeNull();
  });

  it("leaves ArrowDown to the page after a click, and opens no card", async () => {
    vi.spyOn(window, "open").mockImplementation(() => null);
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    const keydowns = recordKeydowns();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    await act(() => userEvent.click(link("the issue")));
    await elapse(HOVER_DELAY_MS * 2);

    await act(() => userEvent.keyboard("{ArrowDown}"));
    await elapse(HOVER_DELAY_MS * 2);

    expect(keydowns).toEqual([false]);
    expect(card()).toBeNull();
  });

  it("moves into the first control that can take focus, skipping a disabled one", async () => {
    install("host-a", { tracker: [{ ...ISSUES, disabledFirst: true }] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    await userEvent.tab();
    await expect.poll(card).not.toBeNull();

    await userEvent.keyboard("{ArrowDown}");

    await expect.poll(() => document.activeElement).toBe(cardAction());
  });

  it("leaves ArrowDown to the page when the open card has nothing to focus", async () => {
    install("host-a", { tracker: [{ ...ISSUES, textOnly: true }] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    const keydowns = recordKeydowns();
    await userEvent.tab();
    await expect.poll(card).not.toBeNull();

    await userEvent.keyboard("{ArrowDown}");

    expect(keydowns.at(-1)).toBe(false);
    expect(document.activeElement).toBe(link("the issue"));
  });

  it("gives a named workspace's card no agent from another workspace", async () => {
    install("host-a", { tracker: [ISSUES] });
    render(
      <PluginMarkdownSurface serverId="host-a" workspaceId={workspace.id} agentId={agent.id}>
        <PluginMarkdownWorkspaceMatchers serverId="host-a" workspaceId="workspace-other">
          <MarkdownRenderer
            text="See [the issue](https://example.com/issues/7)."
            serverId="host-a"
          />
        </PluginMarkdownWorkspaceMatchers>
      </PluginMarkdownSurface>,
    );

    await hoverUntilOpen("the issue");

    expect(cardProps[0]).toMatchObject({ context: "workspace", workspaceId: "workspace-other" });
    expect(cardProps[0]).not.toHaveProperty("agentId");
  });

  it("keeps the agent for a named workspace that is the one around it", async () => {
    install("host-a", { tracker: [ISSUES] });
    render(
      <PluginMarkdownSurface serverId="host-a" workspaceId={workspace.id} agentId={agent.id}>
        <PluginMarkdownWorkspaceMatchers serverId="host-a" workspaceId={workspace.id}>
          <MarkdownRenderer
            text="See [the issue](https://example.com/issues/7)."
            serverId="host-a"
          />
        </PluginMarkdownWorkspaceMatchers>
      </PluginMarkdownSurface>,
    );

    await hoverUntilOpen("the issue");

    expect(cardProps[0]).toMatchObject({
      context: "agent",
      workspaceId: workspace.id,
      agentId: agent.id,
    });
  });

  it("does not open once the link has been pressed, though focus stays on it", async () => {
    vi.spyOn(window, "open").mockImplementation(() => null);
    install("host-a", { tracker: [ISSUES] });
    renderOnHost("See [the issue](https://example.com/issues/7).");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    await act(() => userEvent.click(link("the issue")));
    await elapse(HOVER_DELAY_MS * 2);

    // Pressing the link cancels the card the hover was about to open.
    expect(card()).toBeNull();
  });

  it("leaves the tooltip where no mouse-like pointer hovers", async () => {
    install("host-a", { tracker: [ISSUES] });
    render(
      <PointerCapabilitiesProvider value={TOUCH_POINTER}>
        <PluginMarkdownSurface serverId="host-a">
          <MarkdownRenderer
            text="See [the issue](https://example.com/issues/7)."
            serverId="host-a"
          />
        </PluginMarkdownSurface>
      </PointerCapabilitiesProvider>,
    );

    await hoverUntilOpen("the issue");

    expect(card()).toBeNull();
    expect(link("the issue").getAttribute("href")).toBe("https://example.com/issues/7");
  });

  it("draws no card for the Markdown of another host", async () => {
    install("host-a", { tracker: [ISSUES] });
    render(
      <PluginMarkdownSurface serverId="host-a">
        <MarkdownRenderer text="See [elsewhere](https://example.com/issues/7)." serverId="host-b" />
      </PluginMarkdownSurface>,
    );
    await page.getByRole("link", { name: "elsewhere" }).hover();

    await expect.element(page.getByRole("tooltip"), { timeout: 2000 }).toBeVisible();
    expect(card()).toBeNull();
  });
});
