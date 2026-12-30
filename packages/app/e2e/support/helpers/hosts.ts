import { expect, type Locator, type Page } from "@playwright/test";
import { buildSettingsRoute } from "@/utils/host-routes";
import { identityForeground, type IdentityColorName } from "@/styles/identity-colors";
import { openSettings } from "./app";
import { buildDirectTcpConnection, buildSeededHost } from "./daemon-registry";
import { expectAppRoute } from "./route-assertions";
import {
  clickSettingsBackToWorkspace,
  expectHostConnectionPage,
  openHostConnectionPage,
  settingsHost,
} from "./settings";

const REGISTRY_KEY = "@paseo:daemon-registry";
const SEED_NONCE_KEY = "@paseo:e2e-seed-nonce";
const DISABLE_DEFAULT_SEED_ONCE_KEY = "@paseo:e2e-disable-default-seed-once";
const UNREACHABLE_ENDPOINT = "127.0.0.1:59999";

type SeededHost = ReturnType<typeof buildSeededHost>;

interface HostInput {
  serverId: string;
  label: string;
  /** Without one the host is unreachable. */
  port?: number;
}

function seededHost({ serverId, label, port }: HostInput): SeededHost {
  const endpoint = port === undefined ? UNREACHABLE_ENDPOINT : `127.0.0.1:${port}`;
  return buildSeededHost({ serverId, label, endpoint, nowIso: new Date().toISOString() });
}

/** The registry with these hosts too. `primaryLabel` renames the first one already there. */
function addHosts(
  registry: SeededHost[],
  hosts: readonly HostInput[],
  primaryLabel?: string,
): SeededHost[] {
  const [primary, ...others] = registry;
  const renamed =
    primary && primaryLabel ? [{ ...primary, label: primaryLabel }, ...others] : registry;
  const added = hosts.filter(
    ({ serverId }) => !registry.some((entry) => entry.serverId === serverId),
  );
  return [...renamed, ...added.map(seededHost)];
}

// The auto-seed fixture writes the registry and a nonce on every navigation. Setting the
// disable-once flag to that nonce makes it skip one document load, so what is in storage now
// survives the next one. This avoids depending on the (unspecified) ordering of multiple Playwright
// init scripts, and needs a first navigation to have happened.
export async function keepStorageOnNextLoad(page: Page): Promise<void> {
  await page.evaluate(
    (keys) => {
      const nonce = localStorage.getItem(keys.nonce);
      if (!nonce) {
        throw new Error("Expected the e2e seed nonce before reloading.");
      }
      localStorage.setItem(keys.disableSeedOnce, nonce);
    },
    { nonce: SEED_NONCE_KEY, disableSeedOnce: DISABLE_DEFAULT_SEED_ONCE_KEY },
  );
}

/** Edits the configured hosts. The app reads them on the next load. */
async function editHostRegistry(
  page: Page,
  edit: (registry: SeededHost[]) => SeededHost[],
): Promise<void> {
  const saved = await page.evaluate((key) => localStorage.getItem(key), REGISTRY_KEY);
  const registry = JSON.stringify(edit(saved ? JSON.parse(saved) : []));
  await page.evaluate(([key, value]) => localStorage.setItem(key, value), [
    REGISTRY_KEY,
    registry,
  ] as const);
  await keepStorageOnNextLoad(page);
}

/** Gives a configured host these direct connections, preferring the first. */
export async function setHostConnectionsAndReload(
  page: Page,
  { serverId, ports }: { serverId: string; ports: [number, ...number[]] },
): Promise<void> {
  const connections = ports.map((port) => buildDirectTcpConnection(`127.0.0.1:${port}`));
  await editHostRegistry(page, (registry) =>
    registry.map((host) =>
      host.serverId === serverId
        ? { ...host, connections, preferredConnectionId: connections[0].id }
        : host,
    ),
  );
  await page.reload();
}

// The multi-host UI (the command-center host label, the sidebar host filter) only renders once
// more than one host exists. The e2e harness runs a single real daemon, so we add an extra registry
// entry pointing at an unreachable endpoint: it stays offline, which is enough to make the UI treat
// the view as multi-host without standing up a second daemon.
//
// Must run AFTER the first navigation; see `editHostRegistry`. Optionally relabels the seeded primary
// host so assertions can target a distinctive name.
export async function addOfflineHostAndReload(
  page: Page,
  input: { serverId: string; label: string; primaryLabel?: string },
): Promise<void> {
  await addOfflineHostsAndReload(page, [input], { primaryLabel: input.primaryLabel });
}

/** Adds several unreachable hosts with one reload. See `addOfflineHostAndReload`. */
export async function addOfflineHostsAndReload(
  page: Page,
  hosts: HostInput[],
  options: { primaryLabel?: string } = {},
): Promise<void> {
  await editHostRegistry(page, (registry) => addHosts(registry, hosts, options.primaryLabel));
  await page.reload();
}

export async function addConnectedHostAndReload(
  page: Page,
  input: {
    serverId: string;
    label: string;
    port: number;
    primaryLabel?: string;
    destination?: string;
  },
): Promise<void> {
  await addConnectedHostsAndReload(page, [input], {
    primaryLabel: input.primaryLabel,
    destination: input.destination,
  });
}

export async function addConnectedHostsAndReload(
  page: Page,
  hosts: Array<HostInput & { port: number }>,
  options?: { primaryLabel?: string; destination?: string },
): Promise<void> {
  await editHostRegistry(page, (registry) => addHosts(registry, hosts, options?.primaryLabel));
  if (options?.destination) await page.goto(options.destination);
  else await page.reload();
}

/** Replaces every configured host, the seeded one included. A host without a port stays offline. */
export async function replaceHostsAndReload(page: Page, hosts: HostInput[]): Promise<void> {
  await editHostRegistry(page, () => hosts.map(seededHost));
  await page.reload();
}

export async function waitForConnectedHost(
  page: Page,
  input: { serverId: string; endpoint: string },
): Promise<void> {
  await page.getByTestId("sidebar-hosts-trigger").click();
  const host = page.getByTestId(`sidebar-host-row-${input.serverId}`);
  const escapedEndpoint = input.endpoint.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Local daemons render "Local" without repeating localhost:<port>; remote hosts render the endpoint.
  await expect(host).toContainText(new RegExp(`${escapedEndpoint}|Local`), { timeout: 30_000 });
  await expect(host).toContainText(/\d+(?:\.\d+)?(?:µs|ms|s)/, { timeout: 30_000 });
  await page.keyboard.press("Escape");
  await expect(host).not.toBeVisible();
}

/** The cog beside Add host in the sidebar host picker. */
export function manageHostsButton(page: Page): Locator {
  return page.getByRole("button", { name: "Manage hosts", exact: true });
}

/** Settings is on the host's Connection page and the picker that led there is gone. */
export async function expectHostsSettingsOpen(page: Page, serverId: string): Promise<void> {
  await expectHostConnectionPage(page, serverId);
  await expect(manageHostsButton(page)).toHaveCount(0);
}

/** On a phone, the hosts are listed at the Settings root. */
export async function expectCompactHostsSettingsOpen(page: Page, serverId: string): Promise<void> {
  await expectAppRoute(page, buildSettingsRoute());
  await expect(settingsHost(page, serverId)).toBeVisible();
  await expect(manageHostsButton(page)).toHaveCount(0);
}

export async function openSidebarDisplayPreferences(page: Page): Promise<void> {
  await page.getByTestId("sidebar-display-preferences-menu").click();
  await expect(page.getByTestId("sidebar-display-preferences-content")).toBeVisible({
    timeout: 10_000,
  });
}

// Host filters live a page below the display-preferences root, so the filter rows only exist
// after walking into that branch.
export async function openSidebarHostFilter(page: Page): Promise<void> {
  await openSidebarDisplayPreferences(page);
  await page.getByTestId("sidebar-display-host-filter").click();
}

// A host's filter row carries a status dot on the left next to its label.
export async function expectHostFilterRow(page: Page, serverId: string): Promise<void> {
  await expect(page.getByTestId(`sidebar-host-filter-${serverId}`)).toBeVisible();
  await expect(page.getByTestId(`sidebar-host-filter-status-${serverId}`)).toBeVisible();
}

export async function toggleHostFilter(page: Page, serverId: string): Promise<void> {
  await page.getByTestId(`sidebar-host-filter-${serverId}`).click();
}

export async function selectAllHostsFilter(page: Page): Promise<void> {
  await page.getByTestId("sidebar-host-filter-all").click();
}

export async function openHostAppearanceSettings(page: Page, serverId: string): Promise<void> {
  await openSettings(page);
  await openHostConnectionPage(page, serverId);
  await expect(page.getByTestId("host-appearance-preview")).toBeVisible({ timeout: 15_000 });
}

const HOST_GLYPH_SLOTS = {
  "page title": "title-host-icon",
  "phone title": "header-title-icon",
  "phone subtitle": "header-subtitle-icon",
} as const;

/** The host's icon, in its color, leading its name on a Settings title or phone header. */
export async function expectHostGlyph(
  page: Page,
  slot: keyof typeof HOST_GLYPH_SLOTS,
  color: IdentityColorName,
): Promise<void> {
  const glyph = page.getByTestId(HOST_GLYPH_SLOTS[slot]).filter({ visible: true }).locator("svg");
  await expect(glyph).toHaveAttribute("stroke", identityForeground(color, "light"));
}

// Settings replaces the workspace sidebar, so badge assertions need the app shell back. Going
// through the in-app back control (rather than a fresh goto) also keeps the auto-seed fixture
// from rewriting the host registry, since init scripts only re-run on a real navigation.
export async function leaveHostAppearanceSettings(page: Page): Promise<void> {
  await clickSettingsBackToWorkspace(page);
  await expect(page.getByTestId("host-appearance-preview")).toHaveCount(0);
}

export async function renameHostFromSettings(page: Page, name: string): Promise<void> {
  await page.getByTestId("host-page-label-edit-button").click();
  const input = page.getByTestId("host-page-rename-modal-input");
  await expect(input).toBeVisible();
  await input.fill(name);
  await page.getByTestId("host-page-rename-modal-submit").click();
  await expect(input).toHaveCount(0);
}

export async function chooseHostColor(page: Page, colorName: string): Promise<void> {
  await page.getByRole("button", { name: /^Color, / }).click();
  await page.getByRole("menuitem", { name: colorName, exact: true }).click();
  await expect(page.getByRole("button", { name: `Color, ${colorName}` })).toBeVisible();
}

export async function chooseHostIcon(page: Page, iconName: string): Promise<void> {
  await page.getByTestId("host-appearance-icon").click();
  await page.getByRole("menuitem", { name: iconName, exact: true }).click();
  await expect(page.getByRole("button", { name: `Icon, ${iconName}` })).toBeVisible();
}

export async function chooseHostBadgeDisplay(
  page: Page,
  option: "Name" | "Icon only" | "Hidden",
): Promise<void> {
  await page.getByTestId("host-appearance-badge-display").click();
  await page.getByRole("menuitem", { name: option, exact: true }).click();
  await expect(page.getByRole("button", { name: `Sidebar badge, ${option}` })).toBeVisible();
}

// The badge is visual-only; the workspace row owns its accessible name. Test IDs keep visual
// assertions from coupling to that row-level accessibility contract.
function hostBadge(page: Page, input: HostBadgeTarget) {
  return page
    .getByTestId(`sidebar-workspace-row-${input.serverId}:${input.workspaceId}`)
    .getByTestId(`host-badge-${input.serverId}`);
}

interface HostBadgeTarget {
  serverId: string;
  workspaceId: string;
  hostName: string;
}

export async function expectHostBadgeName(page: Page, target: HostBadgeTarget): Promise<void> {
  const badge = hostBadge(page, target);
  await expect(badge).toBeVisible({ timeout: 15_000 });
  await expect(badge).toHaveText(target.hostName);
}

export async function expectHostBadgeIconOnly(page: Page, target: HostBadgeTarget): Promise<void> {
  const badge = hostBadge(page, target);
  await expect(badge).toBeVisible({ timeout: 15_000 });
  await expect(badge).not.toHaveText(target.hostName);
  await expect(
    page.getByTestId(`sidebar-workspace-row-${target.serverId}:${target.workspaceId}`),
  ).toHaveAccessibleName(new RegExp(target.hostName));
}

export async function expectNoHostBadge(page: Page, target: HostBadgeTarget): Promise<void> {
  await expect(hostBadge(page, target)).toHaveCount(0, { timeout: 15_000 });
}

// The host sits on the meta line as plain secondary text, so its identity colour lives on the
// server icon alone. The label stays muted like every other item on that line — asserting a
// tinted label or a pill fill would re-assert the design the meta row replaced.
//
// The icon takes the *foreground* variant of the identity colour, not the fill one: it is a
// stroked glyph on a surface, so it has to clear contrast against that surface rather than
// behind white letters. That variant is per-scheme, and the browser project runs light.
export async function expectHostBadgeTinted(
  page: Page,
  target: HostBadgeTarget & { color: IdentityColorName },
): Promise<void> {
  const badge = hostBadge(page, target);
  await expect(badge).toBeVisible({ timeout: 15_000 });
  await expect(badge).toHaveText(target.hostName);
  await expect(badge.locator("svg")).toHaveAttribute(
    "stroke",
    identityForeground(target.color, "light"),
  );
}

export async function expectHostAppearancePreview(
  page: Page,
  input: { serverId: string; hostName: string; color: IdentityColorName },
): Promise<void> {
  const preview = page.getByTestId("host-appearance-preview");
  await expect(preview).toBeVisible();
  const badge = preview.getByTestId(`host-badge-${input.serverId}`);
  await expect(badge).toHaveText(input.hostName);
  await expect(badge.locator("svg")).toHaveAttribute(
    "stroke",
    identityForeground(input.color, "light"),
  );
}

export async function expectHostSelectorStatusIcon(
  trigger: Locator,
  options?: { color?: IdentityColorName },
): Promise<void> {
  const icon = trigger.getByTestId("host-status-icon");
  await expect(icon).toBeVisible({ timeout: 15_000 });
  await expect(icon.getByTestId("host-status-icon-dot")).toBeVisible();
  const svg = icon.locator("svg");
  await expect(svg).toBeVisible();
  if (options?.color) {
    await expect(svg).toHaveAttribute("stroke", identityForeground(options.color, "light"));
  }
}

// What survives this reload was persisted by the app rather than reseeded.
export async function reloadPreservingHostRegistry(page: Page): Promise<void> {
  await keepStorageOnNextLoad(page);
  await page.reload();
}

export async function disconnectAllHostsAndReload(page: Page): Promise<void> {
  await editHostRegistry(page, (registry) =>
    registry.map((host) => ({
      ...host,
      connections: [{ id: "offline", type: "directTcp", endpoint: UNREACHABLE_ENDPOINT }],
      preferredConnectionId: "offline",
    })),
  );
  await page.reload();
}
