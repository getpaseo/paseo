import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, type Locator, type Page } from "@playwright/test";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { IsolatedHostDaemon } from "./isolated-host-daemon";
import type { OutdatedDaemon } from "./daemon-update";
import { DAEMONLESS_DESKTOP_SETTINGS } from "./desktop-settings";
import { openSettings, gotoAppShell } from "./app";
import {
  openSettingsHost,
  openSettingsHostSection,
  seedSavedSettingsHosts,
  selectSettingsHost,
} from "./settings";
import { wsRoutePatternForPort } from "./daemon-port";
import { connectDaemonClient } from "./daemon-client-loader";
import { decodeWsTextFrame, parseWsJsonFrame } from "./ws-frames";
import { goToSetupStep, showSetupAgainFromSettings } from "./onboarding";
import { parseConnectionOfferFromUrl } from "@getpaseo/protocol/connection-offer";

interface PairingHostInput {
  serverId: string;
  label: string;
  endpoint: string;
}

export async function prepareLocalPairingHost(
  page: Page,
  daemon: IsolatedHostDaemon | OutdatedDaemon,
  additionalHosts: PairingHostInput[] = [],
): Promise<void> {
  await page.addInitScript(
    ({ localServerId, desktopSettings }) => {
      (window as unknown as { paseoDesktop: unknown }).paseoDesktop = {
        platform: "darwin",
        invoke: async (command: string) => {
          if (command === "desktop_daemon_status") {
            return {
              serverId: localServerId,
              status: "running",
              listen: null,
              hostname: null,
              pid: null,
              home: "",
              version: null,
              desktopManaged: true,
              error: null,
            };
          }
          if (command === "get_desktop_settings") {
            return desktopSettings;
          }
          return null;
        },
        getPendingOpenProject: async () => null,
        events: { on: async () => () => undefined },
        opener: {
          openUrl: async (url: string) => {
            localStorage.setItem("@paseo:e2e-opened-url", url);
          },
        },
      };
    },
    { localServerId: daemon.serverId, desktopSettings: DAEMONLESS_DESKTOP_SETTINGS },
  );

  await preparePairingHost(page, daemon, additionalHosts);
}

type PairingHost =
  | Pick<IsolatedHostDaemon, "serverId" | "port">
  | Pick<OutdatedDaemon, "serverId" | "endpoint">;

export async function openDevicesPage(page: Page, daemon: PairingHost): Promise<void> {
  await openAppOnPairingHost(page, daemon);
  await openSettings(page);
  await openSettingsHost(page, daemon.serverId);
  await openSettingsHostSection(page, daemon.serverId, "devices");
  await expect(page.getByTestId("devices-connected-clients-card")).toBeVisible();
}

export async function expectConnectedClientRow(
  page: Page,
  title: string | RegExp,
  scopeLabel: string,
): Promise<void> {
  const card = page.getByTestId("devices-connected-clients-card");
  const row = card.getByRole("button", { name: title, exact: typeof title === "string" });
  await expect(row).toBeVisible();
  await expect(card.getByText(scopeLabel, { exact: true }).first()).toBeVisible();
}

export async function expandConnectedClientRow(page: Page, title: string | RegExp): Promise<void> {
  const card = page.getByTestId("devices-connected-clients-card");
  const toggle = card.getByRole("button", { name: title, exact: typeof title === "string" });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(card.getByText("Access", { exact: true }).first()).toBeVisible();
}

/** Hosts without daemon accounts keep the `Pair a device` sheet of ways to connect. */
async function openLegacyPairDeviceSheet(page: Page): Promise<void> {
  await page.getByTestId("devices-pair-button").click();
  await expect(page.getByTestId("devices-relay")).toBeVisible();
}

/** Opens the relay code from `Pair a device`, on a host without accounts. */
export async function openRelayPairing(page: Page): Promise<void> {
  await openLegacyPairDeviceSheet(page);
  await page.getByTestId("devices-relay").click();
}

/** From the relay code of an open pairing sheet to setting the password its warning asks for. */
export async function openPasswordStepOfPairing(pairing: Page | Locator): Promise<void> {
  await pairing.getByTestId("pairing-set-password-button").click();
}

export async function goBackInSheet(sheet: Locator): Promise<void> {
  await sheet.getByTestId("sheet-header-back").click();
}

export async function expectPairingSaysPasswordProtected(pairing: Page | Locator): Promise<void> {
  await expect(pairing.getByTestId("pairing-password-protected-alert")).toBeVisible();
}

export async function preparePairingHost(
  page: Page,
  daemon: PairingHost,
  additionalHosts: PairingHostInput[] = [],
): Promise<void> {
  await openAppOnPairingHost(page, daemon, additionalHosts);
  await openSettings(page);
  await openSettingsHost(page, daemon.serverId);
  await expect(page.getByTestId("devices-pair-button")).toHaveCount(0);
  await openSettingsHostSection(page, daemon.serverId, "devices");
  await expandWaysToConnect(page);
}

/** Relay and Tailscale sit folded under one row of the Access card. */
export async function expandWaysToConnect(page: Page): Promise<void> {
  const row = waysToConnectRow(page);
  await row.click();
  await expect(row).toHaveAttribute("aria-expanded", "true");
}

/** Folded, the row still names the ways that are on. */
export async function expectWaysToConnectFolded(page: Page, summary: string): Promise<void> {
  const row = waysToConnectRow(page);
  await expect(row).toHaveAttribute("aria-expanded", "false");
  await expect(row).toHaveAccessibleName(`Ways to connect, ${summary}`);
  await expect(page.getByRole("switch", { name: "Relay", exact: true })).toHaveCount(0);
}

export async function foldWaysToConnect(page: Page): Promise<void> {
  await waysToConnectRow(page).click();
}

function waysToConnectRow(page: Page): Locator {
  return page.getByRole("button", { name: /^Ways to connect/ });
}

/** Loads the app afresh with `daemon` as its first host, then opens the setup's Mobile step. */
export async function openSetupMobileStep(page: Page, daemon: PairingHost): Promise<void> {
  await openAppOnPairingHost(page, daemon);
  await showSetupAgainFromSettings(page);
  await goToSetupStep(page, "Mobile");
}

async function openAppOnPairingHost(
  page: Page,
  daemon: PairingHost,
  additionalHosts: PairingHostInput[] = [],
): Promise<void> {
  await seedSavedSettingsHosts(page, [
    {
      serverId: daemon.serverId,
      label: "Local pairing host",
      endpoint: "port" in daemon ? `127.0.0.1:${daemon.port}` : daemon.endpoint,
    },
    ...additionalHosts,
  ]);
  await gotoAppShell(page);
}

export async function enableTailscale(page: Page): Promise<void> {
  const toggle = page.getByRole("switch", { name: "Tailscale", exact: true });
  await expect(toggle).toBeEnabled();
  await expect(toggle).not.toBeChecked();
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(toggle).toBeEnabled();
}

export async function expectTailscaleAddress(page: Page, address: string): Promise<void> {
  const row = tailscaleAddressRow(page, address);
  await expect(row).toBeVisible();
  await expect(
    row.getByText("On a phone with Tailscale, add a host at this address"),
  ).toBeVisible();
  await expect(row.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
  const response = await fetch(`http://${address}/api/health`);
  expect(response.ok).toBe(true);
}

/** The switch shows off as soon as it is tapped; the host stops listening when its answer lands. */
async function expectHostUnreachableAt(address: string): Promise<void> {
  await expect
    .poll(() =>
      fetch(`http://${address}/api/health`).then(
        () => "reachable",
        () => "unreachable",
      ),
    )
    .toBe("unreachable");
}

function tailscaleAddressRow(page: Page, address: string) {
  return page.getByTestId("devices-tailscale-address").filter({ hasText: address });
}

export async function disableTailscale(page: Page, address: string): Promise<void> {
  const toggle = page.getByRole("switch", { name: "Tailscale", exact: true });
  await expect(toggle).toBeEnabled();
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeEnabled();
  await expect(tailscaleAddressRow(page, address)).toHaveCount(0);
  await expectHostUnreachableAt(address);
}

/** Reopens the host over its Tailscale address, as a phone on the tailnet would reach it. */
export async function connectThroughTailscale(
  page: Page,
  daemon: { serverId: string; tailscaleAddress: string },
): Promise<void> {
  await preparePairingHost(page, { serverId: daemon.serverId, endpoint: daemon.tailscaleAddress });
  await expectTailscaleAddress(page, daemon.tailscaleAddress);
}

const TURN_OFF_QUESTION =
  "Turn off Tailscale?\n\nThis device is connected through Tailscale and will lose its connection to the host.";

/**
 * Taps the switch off over the Tailscale connection and cancels the question. Every state the row
 * commits from the tap to after Cancel must still show Tailscale on with its address: nothing
 * changes until the user confirms.
 */
export async function cancelTailscaleTurnOff(page: Page, address: string): Promise<void> {
  const row = await recordTailscaleRow(page);
  const question = answerNextDialog(page, "dismiss");
  await page.getByRole("switch", { name: "Tailscale", exact: true }).click();
  expect(await question).toBe(TURN_OFF_QUESTION);
  await page.waitForTimeout(500);
  expect(new Set((await row()).map((state) => `${state.value} ${state.address}`))).toEqual(
    new Set(["on true"]),
  );
  await expect(page.getByRole("switch", { name: "Tailscale", exact: true })).toBeChecked();
  await expect(tailscaleAddressRow(page, address)).toBeVisible();
  expect((await fetch(`http://${address}/api/health`)).ok).toBe(true);
}

/**
 * Confirms turning Tailscale off over the Tailscale connection, which cuts this app off the host.
 * Without the host the row keeps its last status and disables its switch while the page shows the
 * top connection alert.
 */
export async function confirmTailscaleTurnOff(page: Page, address: string): Promise<void> {
  const question = answerNextDialog(page, "accept");
  await page.getByRole("switch", { name: "Tailscale", exact: true }).click();
  expect(await question).toBe(TURN_OFF_QUESTION);
  await expect(
    page.getByTestId("host-connection-error").or(page.getByTestId("devices-offline-banner")),
  ).toBeVisible();
  await expect(page.getByRole("switch", { name: "Tailscale", exact: true })).toBeDisabled();
  await expectHostUnreachableAt(address);
}

function answerNextDialog(page: Page, answer: "accept" | "dismiss"): Promise<string> {
  return new Promise((resolve) => {
    page.once("dialog", async (dialog) => {
      resolve(dialog.message());
      await (answer === "accept" ? dialog.accept() : dialog.dismiss());
    });
  });
}

interface TailscaleRowState {
  /** `none` while the row shows no value yet. */
  value: "on" | "off" | "none";
  address: boolean;
  hint: string;
  labelTop: number;
  hintTop: number;
}

/**
 * Records every state the Tailscale row commits, painted or not: from now on in this page, and
 * from the first paint of every page load after it. Recording again starts a new record.
 */
async function recordTailscaleRow(page: Page): Promise<() => Promise<TailscaleRowState[]>> {
  const record = () => {
    const host = window as unknown as {
      tailscaleRow?: { states: unknown[]; last: string; sample(): void };
    };
    if (host.tailscaleRow) {
      host.tailscaleRow.states = [];
      host.tailscaleRow.last = "";
      host.tailscaleRow.sample();
      return;
    }
    const isVisibleText = (element: Element, text?: string) =>
      element.childElementCount === 0 &&
      (text === undefined
        ? (element.textContent ?? "").trim() !== ""
        : element.textContent === text) &&
      element.getBoundingClientRect().height > 0;
    const readValue = (toggle: Element | null) => {
      if (!toggle) return "none";
      return toggle.getAttribute("aria-checked") === "true" ? "on" : "off";
    };
    const read = () => {
      const label = [...document.querySelectorAll("div, span")].find((element) =>
        isVisibleText(element, "Tailscale"),
      );
      if (!label) return null;
      let row: Element = label;
      while (row.parentElement && !(row as HTMLElement).innerText.includes("\n")) {
        row = row.parentElement;
      }
      const hint = [...row.querySelectorAll("div, span")].find(
        (element) => element !== label && isVisibleText(element),
      );
      const toggle = document.querySelector('[role="switch"][aria-label="Tailscale"]');
      return {
        value: readValue(toggle),
        address: document.querySelector('[data-testid="devices-tailscale-address"]') !== null,
        hint: hint?.textContent ?? "",
        labelTop: Math.round(label.getBoundingClientRect().top),
        hintTop: Math.round(hint?.getBoundingClientRect().top ?? -1),
      };
    };
    const recorder = {
      states: [] as unknown[],
      last: "",
      sample() {
        const state = read();
        const key = JSON.stringify(state);
        if (state && key !== recorder.last) recorder.states.push(state);
        recorder.last = key;
      },
    };
    host.tailscaleRow = recorder;
    new MutationObserver(() => recorder.sample()).observe(document, {
      subtree: true,
      childList: true,
      characterData: true,
      attributes: true,
    });
  };
  await page.addInitScript(record);
  await page.evaluate(record);
  return () =>
    page.evaluate(
      () =>
        (window as unknown as { tailscaleRow: { states: TailscaleRowState[] } }).tailscaleRow
          .states,
    );
}

/**
 * Runs `open`, which first shows the Tailscale row of a host with Tailscale on, and checks the row
 * from its first state to its last: it never shows Tailscale off, and its label and hint keep
 * their text and place until it settles on, with the address below.
 */
export async function expectTailscaleRowLoadsOn(
  page: Page,
  address: string,
  open: () => Promise<void>,
): Promise<void> {
  const row = await recordTailscaleRow(page);
  await open();
  await expect(page.getByRole("switch", { name: "Tailscale", exact: true })).toBeChecked();
  await expect(tailscaleAddressRow(page, address)).toBeVisible();
  const states = await row();
  expect(states.filter((state) => state.value === "off")).toEqual([]);
  expect(
    new Set(states.map(({ hint, labelTop, hintTop }) => `${hint} ${labelTop} ${hintTop}`)).size,
  ).toBe(1);
  expect(states.at(-1)).toMatchObject({ value: "on", address: true });
}

/**
 * Holds every message between the app and the host on `port` for `ms` in each direction, as on a
 * slow network. The returned function brings the connection back to full speed and flushes any
 * queued messages.
 */
export async function slowConnectionToHost(
  page: Page,
  port: number,
  ms: number,
): Promise<() => void> {
  let delay = ms;
  const flushers = new Set<() => void>();
  await page.routeWebSocket(wsRoutePatternForPort(String(port)), (app) => {
    const host = app.connectToServer();
    const appToHost = deliverInOrderAfter(
      () => delay,
      (message) => host.send(message),
    );
    const hostToApp = deliverInOrderAfter(
      () => delay,
      (message) => app.send(message),
    );
    flushers.add(appToHost.flushNow);
    flushers.add(hostToApp.flushNow);
    app.onMessage(appToHost.enqueue);
    host.onMessage(hostToApp.enqueue);
  });
  return () => {
    delay = 0;
    for (const flushNow of flushers) flushNow();
  };
}

function deliverInOrderAfter(delay: () => number, deliver: (message: string | Buffer) => void) {
  const queue: { at: number; message: string | Buffer }[] = [];
  let timer: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    timer = null;
    while (queue[0] && queue[0].at <= Date.now()) deliver(queue.shift()!.message);
    if (queue[0]) timer = setTimeout(flush, queue[0].at - Date.now());
  };
  return {
    enqueue: (message: string | Buffer) => {
      queue.push({ at: Math.max(Date.now() + delay(), queue.at(-1)?.at ?? 0), message });
      if (!timer) flush();
    },
    flushNow: () => {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      while (queue[0]) {
        const next = queue.shift()!;
        try {
          deliver(next.message);
        } catch {
          queue.length = 0;
          break;
        }
      }
    },
  };
}

export async function expectTailscaleUpdateRequired(page: Page): Promise<void> {
  await openLegacyPairDeviceSheet(page);
  const scope = page.getByTestId("devices-pair-sheet");
  await expect(scope.getByRole("switch", { name: "Tailscale", exact: true })).toBeDisabled();
  await expect(scope.getByText("Update this host to use Tailscale", { exact: true })).toBeVisible();
  await expect(scope.getByRole("link", { name: "How to update", exact: true })).toBeVisible();
}

export async function expectTailscaleUnavailable(page: Page): Promise<void> {
  await expect(page.getByRole("switch", { name: "Tailscale", exact: true })).toBeDisabled();
  await expect(
    page.getByText("Tailscale is not running on this host", { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: "Get Tailscale", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
}

export async function refreshTailscaleAvailability(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Refresh", exact: true }).click();
}

export async function expectTailscaleAvailable(
  page: Page,
  options?: { timeout?: number },
): Promise<void> {
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0, options);
  const toggle = page.getByRole("switch", { name: "Tailscale", exact: true });
  await expect(toggle).toBeEnabled(options);
  await expect(toggle).not.toBeChecked(options);
  await expect(
    page.getByText("Direct over your tailnet, enter an address", { exact: true }),
  ).toBeVisible(options);
}

/**
 * Tracks `daemon.get_status` frames on the host socket so Refresh tests can align right after a
 * 2-second poll and verify the button click itself sent a fresh status request.
 */
export function observeDaemonStatusPolling(page: Page, port: number) {
  let lastResponseAt = 0;
  let waitingForResponse: (() => void) | null = null;
  let waitingForRequest: (() => void) | null = null;
  page.on("websocket", (socket) => {
    if (!socket.url().includes(`:${port}`)) return;
    socket.on("framesent", ({ payload }) => {
      const message = decodeWsTextFrame(payload);
      if (message?.includes('"type":"daemon.get_status.request"')) {
        waitingForRequest?.();
        waitingForRequest = null;
      }
    });
    socket.on("framereceived", ({ payload }) => {
      const message = decodeWsTextFrame(payload);
      if (message?.includes('"type":"daemon.get_status.response"')) {
        lastResponseAt = Date.now();
        waitingForResponse?.();
        waitingForResponse = null;
      }
    });
  });

  return {
    async waitForFreshPollWindow(): Promise<void> {
      if (Date.now() - lastResponseAt < 250) return;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waitingForResponse = null;
          reject(new Error("Timed out waiting for daemon status poll"));
        }, 5_000);
        waitingForResponse = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
    waitForStatusRequest(timeoutMs = 1_000): Promise<void> {
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          waitingForRequest = null;
          reject(new Error("Refresh did not send daemon.get_status.request"));
        }, timeoutMs);
        waitingForRequest = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    },
  };
}

export async function enableRelayAndExpectOffer(page: Page): Promise<void> {
  const enableButton = page.getByRole("button", { name: "Enable relay", exact: true });
  await enableButton.click();
  await expect(page.getByRole("img", { name: "Connection QR code" })).toBeVisible();
  await readPairingLink(page);
  await expect(page.getByText("Enable relay?", { exact: true })).toHaveCount(0);
}

interface SentRequest {
  type?: unknown;
  message?: { type?: unknown };
}

/** Counts the requests of one type the app sends to the host on `port`, read from decoded frames. */
export function observeRequestsSent(page: Page, port: number | string, type: string): () => number {
  let sent = 0;
  page.on("websocket", (socket) => {
    if (!socket.url().includes(`:${port}`)) return;
    socket.on("framesent", ({ payload }) => {
      const request = parseWsJsonFrame<SentRequest>(payload);
      if (request?.type === type || request?.message?.type === type) sent += 1;
    });
  });
  return () => sent;
}

/** The app must not ask a host that cannot answer for its pairing offer. */
export function observePairingOfferRequests(page: Page, daemon: OutdatedDaemon): () => void {
  const sent = observeRequestsSent(
    page,
    daemon.endpoint.slice(daemon.endpoint.lastIndexOf(":") + 1),
    "daemon.get_pairing_offer.request",
  );
  return () => expect(sent()).toBe(0);
}

export async function openConnectAnotherDevice(page: Page): Promise<void> {
  await page.getByTestId("devices-connect-another-device").click();
  await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible();
}

export async function openInviteSomeone(page: Page): Promise<void> {
  await page.getByTestId("devices-invite-someone").click();
  await expect(page.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
}

export async function expectInviteSomeoneHidden(page: Page): Promise<void> {
  await expect(page.getByTestId("devices-invite-someone")).toHaveCount(0);
}

export async function expectInviteSomeoneVisible(page: Page): Promise<void> {
  await expect(page.getByTestId("devices-invite-someone")).toBeVisible();
}

export async function selectDevicesHost(page: Page, serverId: string): Promise<void> {
  await selectSettingsHost(page, serverId);
  await openSettingsHostSection(page, serverId, "devices");
}

export async function expectRelayOffInPairOrInvite(page: Page): Promise<void> {
  await expect(page.getByTestId("pair-or-invite-relay-off")).toContainText(
    "Relay is off on this host",
  );
  await expect(page.getByRole("button", { name: "Enable relay", exact: true })).toBeVisible();
  await expect(page.getByRole("img", { name: "Connection QR code" })).toHaveCount(0);
}

export async function enableRelayInPairOrInvite(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Enable relay", exact: true }).click();
  await expect(page.getByTestId("pair-or-invite-relay-off")).toHaveCount(0);
  await expect(page.getByRole("img", { name: "Connection QR code" })).toBeVisible();
}

/** Counts the daemon-config writes the app sends to the host, so a retry is seen on the wire. */
export function observeDaemonConfigWrites(page: Page, daemon: { port: number }): () => number {
  return observeRequestsSent(page, daemon.port, "set_daemon_config_request");
}

/** Clicking Enable relay sends one write, shows the host's reason, and leaves it clickable. */
export async function expectEnableRelayFailure(
  page: Page,
  configWrites: () => number,
  expectedError: string,
): Promise<void> {
  const writesBefore = configWrites();
  await page.getByRole("button", { name: "Enable relay", exact: true }).click();
  await expect.poll(configWrites).toBe(writesBefore + 1);
  await expect(page.getByTestId("pair-or-invite-relay-off")).toContainText(expectedError);
  await expect(page.getByRole("button", { name: "Enable relay", exact: true })).toBeEnabled();
  await expect(page.getByRole("img", { name: "Connection QR code" })).toHaveCount(0);
}

/**
 * Hand-edits the host's config.json to hold a relay address it rejects, so it cannot save a change.
 * The returned function puts the file back.
 */
export async function breakSavedRelayAddress(daemon: {
  paseoHome: string;
}): Promise<() => Promise<void>> {
  const configPath = path.join(daemon.paseoHome, "config.json");
  const original = await readFile(configPath, "utf8");
  const config = JSON.parse(original) as { daemon: { relay: { endpoint: string } } };
  config.daemon.relay.endpoint = "127.0.0.1:0";
  await writeFile(configPath, JSON.stringify(config));
  return () => writeFile(configPath, original);
}

/** The host reports that its latest attempt to reach the relay failed, and why. */
export async function expectHostCannotReachRelay(
  daemon: { port: number },
  reason: string,
): Promise<void> {
  const client = await connectDaemonClient<DaemonClient>({
    clientIdPrefix: "pair-device-relay-status",
    port: daemon.port,
  });
  try {
    await expect
      .poll(async () => (await client.getDaemonStatus()).relay)
      .toMatchObject({ state: "error", lastError: expect.stringContaining(reason) });
  } finally {
    await client.close();
  }
}

export async function expectNoAddressToShare(page: Page): Promise<void> {
  await expect(page.getByTestId("pair-or-invite-no-address")).toContainText(
    "This host has no address to share",
  );
  await expect(page.getByRole("img", { name: "Connection QR code" })).toHaveCount(0);
}

export async function submitInvite(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Create invite", exact: true }).click();
  await expect(page.getByRole("button", { name: "Done", exact: true })).toBeVisible();
}

/** The pairing link on show, once the host's offer is in it. */
export async function readPairingLink(page: Page): Promise<string> {
  const link = page.getByRole("textbox", { name: "Invite link" });
  await expect(link).toHaveValue(/#offer=/);
  return link.inputValue();
}

/** The shared link opens Paseo paired to this host and carries the invite the host just made. */
export async function expectPairingOffer(page: Page, host: { serverId: string }): Promise<void> {
  await expect(page.getByRole("img", { name: "Connection QR code" })).toBeVisible();
  const offer = parseConnectionOfferFromUrl(await readPairingLink(page));
  expect(offer?.serverId).toBe(host.serverId);
  expect(offer?.invite).toBeTruthy();
  await expect(page.getByTestId("pair-or-invite-expiry")).toHaveText(/Expires in \d+m/);
  await expect(page.getByRole("button", { name: "Copy", exact: true })).toBeVisible();
}

export async function fillInviteSomeone(
  page: Page,
  name: string,
  role: "collaborator" | "owner" = "collaborator",
): Promise<void> {
  await page.getByRole("textbox", { name: "Name", exact: true }).fill(name);
  await page
    .getByRole("radio", { name: role === "owner" ? "Owner" : "Collaborator", exact: true })
    .click();
}

export async function expectCollaboratorRoleDetails(page: Page): Promise<Locator> {
  const roleCard = page.getByTestId("pair-or-invite-role");
  const capabilities = page.getByTestId("pair-or-invite-role-capabilities");
  await expect(
    roleCard.getByText("Works in every project on this host", { exact: true }),
  ).toBeVisible();
  await expect(
    capabilities.getByText("What the app lets a Collaborator do", { exact: true }),
  ).toBeVisible();
  const hostUserStatement = capabilities.getByText(
    "Agents and terminals run as your OS user on this machine, with access to your files, commands, and host settings.",
    { exact: true },
  );
  await expect(hostUserStatement).toBeVisible();
  return hostUserStatement;
}

export async function expectOwnerRoleDetails(page: Page): Promise<void> {
  const roleCard = page.getByTestId("pair-or-invite-role");
  const capabilities = page.getByTestId("pair-or-invite-role-capabilities");
  await expect(
    roleCard.getByText("Works in every project and manages this host", { exact: true }),
  ).toBeVisible();
  await expect(
    capabilities.getByText("What the app lets an Owner do", { exact: true }),
  ).toBeVisible();
  await expect(
    capabilities.getByText("Remove this host's first Owner", { exact: true }),
  ).toBeVisible();
}

/** The form is filled in and can be sent: nothing put it back into loading. */
export async function expectInviteFormReady(page: Page, name: string): Promise<void> {
  await expect(page.getByRole("textbox", { name: "Name", exact: true })).toHaveValue(name);
  await expect(page.getByRole("button", { name: "Create invite", exact: true })).toBeEnabled();
}

/** A created invite waits under Shared access, by the name it was made for. */
export async function expectPendingInviteFor(
  page: Page,
  name: string,
  role: "Collaborator" | "Owner",
): Promise<void> {
  await expect(page.getByText("Accounts", { exact: true })).toBeVisible();
  const invitation = pendingInvitesIn(page, "devices-shared-access-card").filter({ hasText: name });
  await expect(invitation).toHaveCount(1);
  await expect(invitation.getByText(role, { exact: true })).toBeVisible();
}

function pendingInvitesIn(page: Page, cardTestId: string) {
  return page.getByTestId(cardTestId).locator('[data-testid^="devices-invitation-"]');
}

/** An invite for your own device waits under Your account, and is nobody's shared access. */
export async function expectOwnPendingInvite(page: Page): Promise<void> {
  await expect(pendingInvitesIn(page, "devices-your-account-card")).toHaveCount(1);
  await expect(page.getByText("Accounts", { exact: true })).toHaveCount(0);
}

export async function revokeOwnPendingInvite(page: Page): Promise<void> {
  const invitation = pendingInvitesIn(page, "devices-your-account-card");
  const question = answerNextDialog(page, "accept");
  await invitation.getByRole("button", { name: "Revoke", exact: true }).click();
  expect(await question).toContain("Revoke invite for Owner?");
  await expect(invitation).toHaveCount(0);
}

interface InvitationReader {
  connect(): Promise<void>;
  listAccessInvitations(): Promise<{ invitations: unknown[] }>;
  close(): Promise<void>;
}

/** Cancelling must not leave an invite behind: the host itself lists no pending invitation. */
export async function expectHostHasNoInvitations(daemon: { port: number }): Promise<void> {
  const client = await connectDaemonClient<InvitationReader>({
    clientIdPrefix: "pair-device-invitations",
    port: daemon.port,
  });
  try {
    expect((await client.listAccessInvitations()).invitations).toEqual([]);
  } finally {
    await client.close();
  }
}

export async function closePairOrInviteSheet(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByRole("button", { name: "Done", exact: true })).toHaveCount(0);
}

export function expectDaemonPidUnchanged(
  before: number | undefined,
  after: number | undefined,
): void {
  expect(before).toBeDefined();
  expect(after).toBe(before);
}

export async function expectCompletePairingQr(page: Page): Promise<void> {
  const qr = page.getByRole("img", { name: "Connection QR code" });
  await qr.scrollIntoViewIfNeeded();
  // IntersectionObserver rounds fractional sheet/scroll coordinates.
  await expect(qr).toBeInViewport({ ratio: 0.999 });
  const bounds = await qr.evaluate((element) => {
    const tile = element.parentElement;
    if (!tile) throw new Error("Pairing QR tile is missing");
    const qrRect = element.getBoundingClientRect();
    const tileRect = tile.getBoundingClientRect();
    return {
      qr: { x: qrRect.x, y: qrRect.y, right: qrRect.right, bottom: qrRect.bottom },
      tile: { x: tileRect.x, y: tileRect.y, right: tileRect.right, bottom: tileRect.bottom },
    };
  });
  expect(bounds.qr.x).toBeGreaterThanOrEqual(bounds.tile.x);
  expect(bounds.qr.y).toBeGreaterThanOrEqual(bounds.tile.y);
  expect(bounds.qr.right).toBeLessThanOrEqual(bounds.tile.right);
  expect(bounds.qr.bottom).toBeLessThanOrEqual(bounds.tile.bottom);
}
