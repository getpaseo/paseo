import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { Page } from "@playwright/test";
import { wsRoutePatternForPort } from "./daemon-port";

type ServerFeature = keyof NonNullable<ServerInfoStatusPayload["features"]>;

/** Strips one `server_info.features` flag from a daemon's frames to simulate an older host. */
export async function stripServerFeature(
  page: Page,
  input: { port: string; feature: ServerFeature },
): Promise<void> {
  await rewriteServerInfo(page, input.port, (serverInfo) => {
    delete serverInfo.features?.[input.feature];
  });
}

/**
 * Makes an open host report a password it keeps apart from access control. No daemon does yet:
 * everything but what `server_info` says about the password stays the real host's.
 */
export async function reportIndependentHostPassword(page: Page, port: number): Promise<void> {
  await rewriteServerInfo(page, String(port), (serverInfo) => {
    serverInfo.passwordConfigured = true;
    serverInfo.features = { ...serverInfo.features, independentHostPassword: true };
  });
}

async function rewriteServerInfo(
  page: Page,
  port: string,
  rewrite: (serverInfo: ServerInfoStatusPayload) => void,
): Promise<void> {
  await page.routeWebSocket(wsRoutePatternForPort(port), (browser) => {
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
        envelope.message.payload?.status === "server_info"
      ) {
        rewrite(envelope.message.payload);
      }
      browser.send(JSON.stringify(envelope));
    });
  });
}
