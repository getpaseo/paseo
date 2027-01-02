import { OpenCode, type OpenCodeClient } from "@opencode/client";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Logger } from "pino";
import type { ProviderRuntimeSettings } from "../../../provider-launch-config.js";
import type { OpenCodeBridge } from "../bridge.js";
import { AbortGroup } from "./abort-scope.js";
import { resolveOpenCodeHomeDir } from "../paths.js";
import { openCodeConfigDirectory, provisionLocalBridge } from "./bridge-provisioning.js";
import { awaitPaseoPlugin } from "./readiness.js";
import {
  compatibleVersion,
  isLocalOpenCodeHost,
  type OpenCodeServiceSelection,
} from "./service-selection.js";
import type { V2Api } from "./api.js";

interface SharedServiceOptions {
  logger: Logger;
  settings?: ProviderRuntimeSettings;
  bridge?: OpenCodeBridge;
}

export interface SharedService {
  client: V2Api;
  exited: Promise<Error>;
  stop(): Promise<void>;
  bindSession(sessionId: string, cwd: string): Promise<void>;
  unbindSession(sessionId: string, cwd: string): Promise<void>;
  refreshLocation(cwd: string, signal?: AbortSignal): Promise<void>;
}

export async function connectSharedService(
  selection: Extract<OpenCodeServiceSelection, { kind: "explicit" | "discovered" }>,
  options: SharedServiceOptions,
): Promise<SharedService> {
  const server = selection.server;
  const { logger } = options;
  const lifetime = new AbortGroup();
  const closed = new Error(`OpenCode external server connection closed (${server.url})`);
  let resolveExited!: (error: Error) => void;
  const exited = new Promise<Error>((resolve) => {
    resolveExited = resolve;
  });
  const authorization = server.password
    ? `Basic ${Buffer.from(`opencode:${server.password}`).toString("base64")}`
    : undefined;
  const markExited = (cause: unknown) => {
    if (lifetime.isAborted) return;
    const error = new Error(`OpenCode server at ${server.url} stopped accepting connections`, {
      cause,
    });
    logger.warn({ url: server.url }, "OpenCode v2 server stopped accepting connections");
    lifetime.abort(error);
    resolveExited(error);
  };
  const client = OpenCode.make({
    baseUrl: server.url,
    ...(authorization ? { headers: { Authorization: authorization } } : {}),
    fetch: lifetime.createFetch({
      onFetchError: (error) => {
        // Paseo does not own this process, so a refused connection is its only exit signal.
        if (isConnectionRefused(error)) markExited(error);
      },
    }),
  });
  let info: Awaited<ReturnType<typeof client.server.info>>;
  try {
    info = await client.server.info({
      signal: AbortSignal.timeout(30_000),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot reach OpenCode v2 server at ${server.url}: ${message}`, {
      cause: error,
    });
  }
  if (!compatibleVersion(info.version))
    throw new Error(
      `Unsupported OpenCode version ${info.version}; version 2.0.10 or newer is required`,
    );
  const bridge = options.bridge;
  const pluginDirectory = bridge ? fileURLToPath(await bridge.materializeV2Plugin()) : undefined;
  if (selection.kind === "discovered" && pluginDirectory) {
    const env = { ...globalThis.process.env, ...options.settings?.env };
    const configDirectory = openCodeConfigDirectory(env);
    const home = resolveOpenCodeHomeDir();
    await mkdir(home, { recursive: true });
    const entries = await client.config.get({ location: { directory: home } });
    if (
      !entries.some(
        (entry) =>
          entry.type === "directory" && path.resolve(entry.path) === path.resolve(configDirectory),
      )
    )
      throw new Error(
        `OpenCode service does not use the expected configuration directory ${configDirectory}; configure the bridge on that service explicitly`,
      );
    await provisionLocalBridge({
      configDirectory,
      artifact: path.join(pluginDirectory, "server.js"),
    });
  }
  const advertised =
    options.settings?.env?.PASEO_OPENCODE_BRIDGE_URL ??
    globalThis.process.env.PASEO_OPENCODE_BRIDGE_URL;
  validateBridgeAddress(selection, bridge, advertised);
  const generation: SharedService = {
    client,
    stop: async () => {
      if (lifetime.isAborted) return;
      lifetime.abort(closed);
      resolveExited(closed);
    },
    exited,
    ...bridgeBindings(client, bridge, advertised, pluginDirectory),
  };
  logger.info({ url: server.url }, "Using existing OpenCode v2 server");
  return generation;
}

function isConnectionRefused(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  return Boolean(
    cause && typeof cause === "object" && "code" in cause && cause.code === "ECONNREFUSED",
  );
}

function validateBridgeAddress(
  selection: Extract<OpenCodeServiceSelection, { kind: "explicit" | "discovered" }>,
  bridge: OpenCodeBridge | undefined,
  advertised: string | undefined,
): void {
  if (advertised) {
    let bridgeUrl: URL;
    try {
      bridgeUrl = new URL(advertised);
    } catch {
      throw new Error("PASEO_OPENCODE_BRIDGE_URL must be an absolute HTTP or HTTPS URL");
    }
    if (bridgeUrl.protocol !== "http:" && bridgeUrl.protocol !== "https:")
      throw new Error("PASEO_OPENCODE_BRIDGE_URL must be an absolute HTTP or HTTPS URL");
  }
  const hostname = new URL(selection.server.url).hostname;
  if (bridge && selection.kind === "explicit" && !advertised && !isLocalOpenCodeHost(hostname))
    throw new Error(
      "Remote OpenCode requires PASEO_OPENCODE_BRIDGE_URL pointing to a reachable Paseo bridge tunnel and the Paseo plugin installed on the server",
    );
}

interface BindOutput {
  error?: unknown;
  features?: { mcpTools?: boolean };
}

type BridgeClient = Pick<V2Api, "plugin"> & { rpc: Pick<OpenCodeClient["rpc"], "call"> };
type BridgeConnection = Pick<OpenCodeBridge, "sharedV2Connection" | "hasMcpTools">;

export function bridgeBindings(
  client: BridgeClient,
  bridge: BridgeConnection | undefined,
  advertised?: string,
  pluginDirectory?: string,
): Pick<SharedService, "bindSession" | "unbindSession" | "refreshLocation"> {
  return {
    bindSession: async (sessionId, cwd) => {
      if (!bridge) return;
      const location = { directory: cwd };
      try {
        await awaitPaseoPlugin({ client, location });
      } catch (error) {
        throw new Error(
          `Cannot verify the Paseo tool bridge plugin in OpenCode. Install the plugin from ${pluginDirectory ?? "Paseo's runtime directory"}: ${describeError(error)}`,
          { cause: error },
        );
      }
      let result: Awaited<ReturnType<typeof client.rpc.call>>;
      let bridgeToken: string | undefined;
      try {
        const connection = bridge.sharedV2Connection(advertised);
        bridgeToken = connection.token;
        result = await client.rpc.call({
          location,
          rpcID: "paseo.bridge",
          method: "bind",
          input: { sessionID: sessionId, ...connection },
        });
      } catch (error) {
        throw new Error(
          `Cannot bind the OpenCode session to the Paseo tool bridge. Configure a reachable bridge URL: ${describeError(error, bridgeToken ? [bridgeToken] : undefined)}`,
          { cause: error },
        );
      }
      const output = result.output as BindOutput | undefined;
      if (output?.error !== undefined) throw new Error(String(output.error));
      // An OpenCode older than 2.0.29, or a plugin from an older Paseo, ignores MCP tools.
      if (bridge.hasMcpTools(sessionId) && output?.features?.mcpTools !== true)
        throw new Error(
          `This OpenCode server cannot run the agent's MCP servers. Update OpenCode to 2.0.29 or newer${pluginDirectory ? `, install the Paseo plugin from ${pluginDirectory}, and restart the server` : ""}.`,
        );
    },
    unbindSession: async (sessionId, cwd) => {
      if (bridge)
        await client.rpc.call(
          {
            location: { directory: cwd },
            rpcID: "paseo.bridge",
            method: "unbind",
            input: { sessionID: sessionId, ...bridge.sharedV2Connection(advertised) },
          },
          { signal: AbortSignal.timeout(2_000) },
        );
    },
    refreshLocation: async (cwd, signal) => {
      if (!bridge) return;
      const location = { directory: cwd };
      await awaitPaseoPlugin({ client, location, signal });
      await client.rpc.call(
        { location, rpcID: "paseo.bridge", method: "refresh", input: {} },
        { signal },
      );
    },
  };
}

const MAX_ERROR_CAUSE_DEPTH = 8;

function describeError(error: unknown, secrets: readonly string[] = []): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let current: unknown = error;
  for (
    let depth = 0;
    current !== undefined && current !== null && depth < MAX_ERROR_CAUSE_DEPTH;
    depth += 1
  ) {
    if (seen.has(current)) break;
    seen.add(current);
    const { label, next } = inspectErrorStep(current);
    if (label && !parts.includes(label)) parts.push(label);
    current = next;
  }
  const summary = parts.join(": ") || String(error);
  return redactSecrets(summary, secrets);
}

function inspectErrorStep(current: unknown): { label?: string; next?: unknown } {
  if (typeof current !== "object" || current === null) {
    return { label: String(current), next: undefined };
  }
  const code = readStringProperty(current, "code");
  if (current instanceof AggregateError && current.errors.length > 0 && !current.message) {
    const first: unknown = current.errors[0];
    const next = current.cause !== undefined ? current.cause : first;
    const label = hasErrorCode(next, code) ? undefined : formatWithCode(current.name, code);
    return { label, next };
  }
  const message = readStringProperty(current, "message");
  const tag = readStringProperty(current, "_tag") ?? readStringProperty(current, "name");
  const cause: unknown = Reflect.get(current, "cause");
  const aggregateFirst = current instanceof AggregateError ? current.errors[0] : undefined;
  const next = cause ?? aggregateFirst;
  const base = message ?? tag ?? code;
  if (base) return { label: formatWithCode(base, code), next };
  return { label: String(current), next: undefined };
}

function hasErrorCode(value: unknown, code: string | undefined): boolean {
  if (!code) return true;
  if (typeof value !== "object" || value === null) return false;
  return (
    readStringProperty(value, "code") === code ||
    readStringProperty(value, "message")?.includes(code) === true
  );
}

function formatWithCode(label: string, code: string | undefined): string {
  return code && !label.includes(code) ? `${label} (${code})` : label;
}

function readStringProperty(value: object, key: string): string | undefined {
  const candidate: unknown = Reflect.get(value, key);
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function redactSecrets(text: string, secrets: readonly string[]): string {
  let result = text;
  for (const secret of secrets) {
    if (secret) result = result.replaceAll(secret, "[redacted]");
  }
  return result
    .replace(/(\bauthorization\s*[:=]\s*(?:bearer|basic)\s+)\S+/gi, "$1[redacted]")
    .replace(
      /(\bbearer\s+)(?=[A-Za-z0-9._~+/=-]*[0-9._~+/=-])[A-Za-z0-9._~+/=-]{8,}/gi,
      "$1[redacted]",
    )
    .replace(/(https?:\/\/)([^/@\s]+@)/gi, "$1[redacted]@");
}
