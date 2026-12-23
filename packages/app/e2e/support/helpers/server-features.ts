import type { Page } from "@playwright/test";
import { wsRoutePatternForPort } from "./daemon-port";

/** Strips one `server_info.features` flag from a daemon's frames to simulate an older host. */
export async function stripServerFeature(
  page: Page,
  input: { port: string; feature: string },
): Promise<void> {
  await page.routeWebSocket(wsRoutePatternForPort(input.port), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") {
        browser.send(message);
        return;
      }
      const envelope = JSON.parse(message);
      if (
        envelope.message?.type === "status" &&
        envelope.message.payload?.status === "server_info" &&
        envelope.message.payload.features
      ) {
        delete envelope.message.payload.features[input.feature];
      }
      browser.send(JSON.stringify(envelope));
    });
  });
}
