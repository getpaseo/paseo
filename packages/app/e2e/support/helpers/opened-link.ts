import { createServer, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { expect, type Page } from "@playwright/test";

/** A relay that takes connections and never answers, so a link through it stays connecting. */
export async function startSilentRelay() {
  const sockets = new Set<Socket>();
  let connected = () => {};
  const dialed = new Promise<void>((resolve) => {
    connected = resolve;
  });
  let hungUp: (lifetimeMs: number) => void = () => {};
  const firstConnectionLifetimeMs = new Promise<number>((resolve) => {
    hungUp = resolve;
  });
  const server = createServer((socket) => {
    const openedAt = performance.now();
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      hungUp(performance.now() - openedAt);
    });
    socket.on("error", () => socket.destroy());
    socket.resume();
    connected();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    endpoint: `127.0.0.1:${(server.address() as AddressInfo).port}`,
    /** Resolves once the app has connected. */
    dialed,
    /** How long the app's first connection lasted, once it has hung up. */
    firstConnectionLifetimeMs,
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** The pairing sheet an opened link brings up, with that link already filled in. */
export async function expectPairingSheetFor(page: Page, link: string): Promise<void> {
  // A link loaded as a page arrives with the app's origin in front of it.
  const sent = link.includes("#") ? link.slice(link.indexOf("#")) : link;
  await expect(page.getByTestId("pair-link-input")).toHaveValue(
    new RegExp(`${sent.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`),
    { timeout: 30_000 },
  );
}

export async function expectPairingSheetClosed(page: Page): Promise<void> {
  await expect(page.getByTestId("pair-link-modal")).toHaveCount(0, { timeout: 30_000 });
}

/** Cancel on an opened link's sheet leaves Add Host altogether. */
export async function cancelOpenedLink(page: Page): Promise<void> {
  await page.getByTestId("pair-link-cancel").click();
  await expectPairingSheetClosed(page);
  await expect(page.getByTestId("add-host-method-modal")).toHaveCount(0);
}
