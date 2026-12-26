import type { ServerInfoStatusPayload } from "@getpaseo/protocol/messages";
import type { Page } from "@playwright/test";
import { wsRoutePatternForPort } from "./daemon-port";

export type ServerFeature = keyof NonNullable<ServerInfoStatusPayload["features"]>;

/**
 * Strips the named `server_info.features` flags from a daemon WebSocket JSON frame (supporting
 * both wrapped `{ type: "session", message }` and flat envelopes). Returns `null` when unchanged.
 */
export function stripServerInfoFeaturesFromText(
  text: string | null,
  features: ReadonlySet<ServerFeature>,
): string | null {
  if (features.size === 0 || text === null) return null;
  let envelope: {
    type?: unknown;
    message?: { type?: unknown; payload?: ServerInfoStatusPayload };
    payload?: ServerInfoStatusPayload;
  };
  try {
    envelope = JSON.parse(text);
  } catch {
    return null;
  }
  const message = envelope.message ?? envelope;
  if (message.type !== "status" || message.payload?.status !== "server_info") return null;
  const featureMap = message.payload.features;
  if (!featureMap) return null;
  for (const feature of features) {
    delete featureMap[feature];
  }
  return JSON.stringify(envelope);
}

/** Strips one `server_info.features` flag from a daemon's frames to simulate an older host. */
export async function stripServerFeature(
  page: Page,
  input: { port: string; feature: ServerFeature },
): Promise<void> {
  const features = new Set<ServerFeature>([input.feature]);
  await page.routeWebSocket(wsRoutePatternForPort(input.port), (browser) => {
    const server = browser.connectToServer();
    browser.onMessage((message) => server.send(message));
    server.onMessage((message) => {
      if (typeof message !== "string") {
        browser.send(message);
        return;
      }
      browser.send(stripServerInfoFeaturesFromText(message, features) ?? message);
    });
  });
}
