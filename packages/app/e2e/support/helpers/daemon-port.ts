import { readFileSync } from "node:fs";
import path from "node:path";
import { escapeRegex } from "./regex";

/**
 * Resolves the isolated E2E daemon's port, which Playwright's globalSetup
 * publishes into the environment before any spec runs. Helpers and specs that
 * build daemon WebSocket URLs, route patterns, or host endpoints share this
 * accessor instead of re-reading the env var.
 *
 * The port-6767 guard is a hard guardrail: 6767 is the developer's default
 * daemon, which manages real agents. The e2e port is never legitimately 6767,
 * so refusing it here keeps every test off the developer daemon.
 */
export function getE2EDaemonPort(): string {
  const port = process.env.E2E_DAEMON_PORT;
  if (!port) {
    throw new Error("E2E_DAEMON_PORT is not set (expected from the Playwright worker fixture).");
  }
  if (port === "6767") {
    throw new Error("E2E_DAEMON_PORT must not point at the developer daemon (6767).");
  }
  return port;
}

/**
 * Returns `requestInit` with the isolated E2E daemon's `local-credential`
 * bearer header for authenticating direct `/_internal/mcp/agents` owner calls.
 */
export function getE2EMcpRequestInit(): { headers: Record<string, string> } {
  const paseoHome = process.env.E2E_PASEO_HOME;
  if (!paseoHome) {
    throw new Error("E2E_PASEO_HOME is not set (expected from the Playwright worker fixture).");
  }
  const token = readFileSync(path.join(paseoHome, "local-credential"), "utf8").trim();
  return {
    headers: {
      Authorization: `Bearer ${token}`,
    },
  };
}

/**
 * Playwright `routeWebSocket` matcher for a WebSocket on `port`. Matches the
 * `:<port>` segment at a word boundary, so it catches the URL regardless of
 * host or path. Use this when intercepting connections to an arbitrary port
 * (e.g. blocking an unreachable test host); for the E2E daemon itself, prefer
 * `daemonWsRoutePattern()`.
 */
export function wsRoutePatternForPort(port: string): RegExp {
  return new RegExp(`:${escapeRegex(port)}\\b`);
}

/** `routeWebSocket` matcher for the isolated E2E daemon's WebSocket. */
export function daemonWsRoutePattern(): RegExp {
  return wsRoutePatternForPort(getE2EDaemonPort());
}
