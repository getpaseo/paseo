import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect } from "../fixtures";
import { connectDaemonClient } from "./daemon-client-loader";
import type { DaemonWebSocketGate } from "./daemon-websocket-gate";
import { pluginRequirements, withInstalledPreparedPlugins } from "./plugin-fixture";
import { providerListRow } from "./provider-row-menu";
import { providerRows } from "./settings-list-and-item";

/** Reordering providers by dragging their rows in Settings. */

interface ProviderOrderClient {
  connect(): Promise<void>;
  close(): Promise<void>;
  getDaemonConfig(): Promise<{ config: { providers?: Record<string, unknown> } }>;
  patchDaemonConfig(patch: {
    providers?: Record<string, unknown>;
    removeProviders?: string[];
  }): Promise<unknown>;
}

/** The order entries a host was written, per provider ID. */
export type WrittenOrder = Record<string, { order?: number }>;

export interface SeededProviders {
  /**
   * Waits until the host holds `place` for a provider. A list shows a drop before the host has it,
   * so a journey ends on this to keep its write from landing after `restore`.
   */
  expectSavedPlace(providerId: string, place: number): Promise<void>;
  restore(): Promise<void>;
}

/**
 * Adds providers that are ready to use, and afterwards puts the host's provider entries back, so
 * it lists providers in registration order again.
 */
export async function seedReorderableProviders(
  providers: { id: string; name: string }[],
): Promise<SeededProviders> {
  const client = await connectDaemonClient<ProviderOrderClient>({
    clientIdPrefix: "provider-order-e2e",
  });
  const readEntries = async () => (await client.getDaemonConfig()).config.providers ?? {};
  const before = await readEntries();
  await client.patchDaemonConfig({
    providers: Object.fromEntries(
      providers.map(({ id, name }) => [
        id,
        {
          extends: "claude",
          label: name,
          command: ["node"],
          models: [{ id: `${id}-model`, label: `${name} model`, isDefault: true }],
        },
      ]),
    ),
  });
  return {
    async expectSavedPlace(providerId, place) {
      await expect
        .poll(async () => (await readEntries())[providerId])
        .toMatchObject({
          order: place,
        });
    },
    async restore() {
      // A patch cannot take a key out of an entry, so an entry that gained `order` is replaced.
      const stale = Object.entries(await readEntries())
        .filter(([id, entry]) => !(id in before) || hasOrder(entry) !== hasOrder(before[id]))
        .map(([id]) => id);
      await client.patchDaemonConfig({ removeProviders: stale });
      await client.patchDaemonConfig({
        providers: Object.fromEntries(
          stale.filter((id) => id in before).map((id) => [id, before[id]]),
        ),
      });
      await client.close();
    },
  };
}

function hasOrder(entry: unknown): boolean {
  return typeof entry === "object" && entry !== null && "order" in entry;
}

export function dragHandle(page: Page, name: string): Locator {
  return page
    .getByTestId("provider-list")
    .filter({ visible: true })
    .getByRole("button", { name: `Reorder ${name}`, exact: true });
}

export function dragHandles(page: Page): Locator {
  return page
    .getByTestId("provider-list")
    .filter({ visible: true })
    .getByRole("button", { name: /^Reorder / });
}

// The handle keeps its place in the row while hidden, so only its opacity says whether it shows.
export async function expectDragHandleShown(page: Page, name: string): Promise<void> {
  await expect
    .poll(() =>
      dragHandle(page, name).evaluate((element) =>
        element.checkVisibility({ opacityProperty: true }),
      ),
    )
    .toBe(true);
}

export async function expectDragHandleHidden(page: Page, name: string): Promise<void> {
  await expect
    .poll(() =>
      dragHandle(page, name).evaluate((element) =>
        element.checkVisibility({ opacityProperty: true }),
      ),
    )
    .toBe(false);
}

export async function listedProviderNames(page: Page): Promise<string[]> {
  await expect(providerRows(page).first()).toBeVisible();
  const labels = await providerRows(page).evaluateAll((rows) =>
    rows.map((row) => row.getAttribute("aria-label") ?? ""),
  );
  return labels.map((label) => label.replace(/ provider details$/, ""));
}

export async function expectListedOrder(page: Page, names: string[]): Promise<void> {
  await expect.poll(() => listedProviderNames(page)).toEqual(names);
}

/** `names` with `name` taken out and put where `target` stands. */
export function movedTo(names: string[], name: string, target: string): string[] {
  const moved = names.filter((candidate) => candidate !== name);
  moved.splice(names.indexOf(target), 0, name);
  return moved;
}

async function centerOf(locator: Locator): Promise<{ x: number; y: number }> {
  const box = await locator.boundingBox();
  if (!box) throw new Error("Nothing to drag: the element is not on screen");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

/** Drags a provider by its handle to where another provider stands, and drops it there. */
export async function dragProvider(page: Page, name: string, target: string): Promise<void> {
  await providerListRow(page, target).scrollIntoViewIfNeeded();
  await providerListRow(page, name).hover();
  const from = await centerOf(dragHandle(page, name));
  const to = await centerOf(providerListRow(page, target));
  await page.mouse.move(from.x, from.y);
  await page.mouse.down();
  await page.mouse.move(from.x, from.y + Math.sign(to.y - from.y) * 10, { steps: 4 });
  await page.mouse.move(from.x, to.y, { steps: 20 });
  await page.mouse.up();
}

/** Every config write the app sends from now on, as the providers each one named. */
export function recordConfigWrites(gate: DaemonWebSocketGate): WrittenOrder[] {
  const writes: WrittenOrder[] = [];
  gate.routeClientRequests((request) => {
    if (request.type === "set_daemon_config_request") {
      const config = request.config as { providers?: WrittenOrder };
      writes.push(config.providers ?? {});
    }
    return null;
  }, "No config write to record");
  return writes;
}

/** Refuses the next config write the way a host that cannot save answers. */
export function refuseNextConfigWrite(gate: DaemonWebSocketGate, error: string): void {
  gate.replyToNextClientRequest(
    (request) => request.type === "set_daemon_config_request",
    (request) => ({
      type: "rpc_error",
      payload: { requestType: request.type, error, code: "handler_error" },
    }),
  );
}

/** The model picker's providers among `names`, top to bottom. */
export async function expectPickerProviderOrder(
  page: Page,
  providers: { id: string; name: string }[],
): Promise<void> {
  const wanted = providers.map(({ id }) => `model-provider-${id}`);
  await expect
    .poll(async () => {
      const listed = await page
        .getByTestId("model-picker-rail")
        .locator('[data-testid^="model-provider-"]')
        .evaluateAll((rows) => rows.map((row) => row.getAttribute("data-testid")!));
      return listed.filter((id) => wanted.includes(id));
    })
    .toEqual(wanted);
}

/**
 * Runs with a plugin provider registered under `provider.id`, which may hold characters that
 * config.json refuses in a provider ID.
 */
export async function withPluginProvider(
  provider: { id: string; name: string },
  run: () => Promise<void>,
): Promise<void> {
  const pluginId = "provider-order-fixture";
  const directory = await mkdtemp(path.join(tmpdir(), `paseo-${pluginId}-`));
  try {
    await writeFile(
      path.join(directory, "paseo-plugin.json"),
      JSON.stringify({ id: pluginId, requirements: pluginRequirements }),
    );
    await writeFile(
      path.join(directory, "index.server.ts"),
      `export default function contribute(server: { registerProvider(provider: unknown): void }) {
  server.registerProvider({
    id: ${JSON.stringify(provider.id)},
    label: ${JSON.stringify(provider.name)},
    async connect() {
      throw new Error("This provider only takes a place in the list.");
    },
  });
  return () => undefined;
}
`,
    );
    await withInstalledPreparedPlugins([{ id: pluginId, directory }], run);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** The same drag made with a finger: the handle is held until it takes hold, then moved. */
export async function touchDragProvider(page: Page, name: string, target: string): Promise<void> {
  const from = await centerOf(dragHandle(page, name));
  const to = await centerOf(providerListRow(page, target));
  const session = await page.context().newCDPSession(page);
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", y?: number) =>
    session.send("Input.dispatchTouchEvent", {
      type,
      touchPoints: y === undefined ? [] : [{ x: from.x, y }],
    });
  await touch("touchStart", from.y);
  // The list takes hold of a row after a press held still.
  await page.waitForTimeout(300);
  for (let step = 1; step <= 20; step += 1) {
    await touch("touchMove", from.y + ((to.y - from.y) * step) / 20);
  }
  await touch("touchEnd");
  await session.detach();
}

export async function expectConfigWrites(writes: WrittenOrder[], count: number): Promise<void> {
  await expect.poll(() => writes.length).toBe(count);
}

/** The write that places every listed provider where it now stands. */
export function placesOf(providerIds: string[]): WrittenOrder {
  return Object.fromEntries(providerIds.map((id, order) => [id, { order }]));
}

/** `names` with `name` listed after every other one. */
export function listedLast(names: string[], name: string): string[] {
  return [...names.filter((candidate) => candidate !== name), name];
}
