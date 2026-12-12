import { execCommand } from "@getpaseo/plugin/server";
import {
  negotiateProviderCapabilities,
  type ProviderCapability,
  type ProviderCatalog,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderRegistration,
  type ProviderStatus,
} from "@getpaseo/plugin/server/provider";
import { launchKey, presentCatalog } from "./catalog.js";
import { FreehandError, FreehandServerClient } from "./client.js";
import { FreehandSession } from "./session.js";
import { listFreehandSessions } from "./sessions.js";
import {
  modelsResponseSchema,
  okResponseSchema,
  persistenceSchema,
  stateResponseSchema,
} from "./wire.js";

const FREEHAND_CAPABILITIES = [
  "prompt.message",
  "prompt.command",
  "prompt.image",
  "prompt.steer",
  "session.archive",
  "session.unarchive",
  "session.configure",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.revert.both",
  "session.revert.conversation",
  "session.revert.files",
] as const satisfies readonly ProviderCapability[];

export function createFreehandProvider(): ProviderRegistration {
  return {
    requiresConfiguration: true,
    id: "freehand",
    label: "Freehand",
    description:
      "Microsoft Research's minimalist coding agent harness — one bash tool, self-managed context, steering, and rewind.",
    icon: "icon.svg",
    command: ["freehand"],
    docsUrl: "https://github.com/microsoft/FreeHand/blob/main/docs/usage.md",
    installation: {
      installUrl: "https://github.com/microsoft/FreeHand#install",
      async inspect({ launch, signal }) {
        if (!launch?.resolved) return { status: "not_installed" };
        const version = await readFreehandVersion(launch, signal);
        return version ? { status: "installed", version } : { status: "installed" };
      },
    },
    async getCatalogCacheKey(options) {
      return launchKey(requireLaunch(options.launch));
    },
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic:
            "Install Freehand (`uv tool install freehand-ai`) and ensure `freehand` is on PATH.",
        };
      }
      return checkStatus(launch);
    },
    async connect(request) {
      if (!request.versions.includes(1)) {
        throw new FreehandError("protocol", "Provider protocol version 1 is required");
      }
      const launch = requireLaunch(request.launch);
      const capabilities = negotiateProviderCapabilities(
        request.capabilities,
        FREEHAND_CAPABILITIES,
      );
      return createConnection(launch, capabilities);
    },
  };
}

function requireLaunch(launch: ProviderLaunch | undefined): ProviderLaunch {
  if (!launch) {
    throw new FreehandError("missing_launch", "Freehand requires a daemon-resolved executable");
  }
  return launch;
}

async function readFreehandVersion(
  launch: ProviderLaunch,
  signal?: AbortSignal,
): Promise<string | null> {
  try {
    const { stdout } = await execCommand(launch.command, [...launch.args, "--version"], {
      env: launch.env,
      timeout: 5_000,
      maxBuffer: 8_192,
      signal,
    });
    const match = /\b(\d+\.\d+\.\d+(?:[-+][^\s]+)?)\b/.exec(stdout);
    return match ? match[1]! : stdout.trim() || null;
  } catch {
    return null;
  }
}

async function checkStatus(launch: ProviderLaunch): Promise<ProviderStatus> {
  const version = await readFreehandVersion(launch);
  if (!version) {
    return {
      available: false,
      diagnostic: `Could not run \`${launch.command} --version\`.`,
    };
  }
  return {
    available: true,
    diagnostic: `Freehand ${version} (${launch.command})`,
  };
}

function createConnection(
  launch: ProviderLaunch,
  capabilities: readonly ProviderCapability[],
): ProviderConnection {
  const listeners = new Set<(event: ProviderEvent) => void>();
  const sessions = new Map<string, FreehandSession>();
  const client = new FreehandServerClient({ launch });
  let cachedCatalog: ProviderCatalog | null = null;

  const emit = (event: ProviderEvent) => {
    for (const listener of listeners) {
      listener(event);
    }
  };

  const failRequest = (requestId: string, error: unknown, sessionId?: string) => {
    emit({
      type: "request.failed",
      requestId,
      ...(sessionId ? { sessionId } : {}),
      error: {
        code: error instanceof FreehandError ? error.code : "freehand_error",
        message: error instanceof Error ? error.message : String(error),
      },
    });
  };

  const loadCatalog = async (cwd?: string): Promise<ProviderCatalog> => {
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    const [modelsResp, stateResp] = await Promise.all([
      client.get(`/api/models${query}`, modelsResponseSchema),
      client.get("/api/state", stateResponseSchema),
    ]);
    const catalog = presentCatalog(modelsResp, stateResp);
    cachedCatalog = catalog;
    return catalog;
  };

  const withRequest = async (
    requestId: string,
    fn: () => Promise<void>,
    sessionId?: string,
  ): Promise<void> => {
    try {
      await fn();
      emit({ type: "request.completed", requestId });
    } catch (error) {
      failRequest(requestId, error, sessionId);
    }
  };

  const requireSession = (sessionId: string): FreehandSession => {
    const session = sessions.get(sessionId);
    if (!session) throw new FreehandError("not_found", "Session not found");
    return session;
  };

  const handleSessionAction = async (input: ProviderInput): Promise<void> => {
    switch (input.type) {
      case "session.prompt": {
        const session = sessions.get(input.sessionId);
        if (!session) {
          emit({
            type: "session.prompt_result",
            sessionId: input.sessionId,
            clientMessageId: input.prompt.clientMessageId,
            result: { type: "failed", error: { message: "Freehand session not found" } },
          });
          return;
        }
        await session.prompt(input.prompt).catch(() => undefined);
        return;
      }

      case "session.configure":
        await withRequest(
          input.requestId,
          () => requireSession(input.sessionId).configure(input.changes),
          input.sessionId,
        );
        return;

      case "session.interrupt":
        await sessions
          .get(input.sessionId)
          ?.cancel()
          .catch(() => undefined);
        return;

      case "session.revert":
        await withRequest(
          input.requestId,
          () => requireSession(input.sessionId).revert(input.token, input.scope),
          input.sessionId,
        );
        return;

      case "session.archive":
      case "session.unarchive":
        await withRequest(input.requestId, async () => {
          const saved = persistenceSchema.parse(input.persistence.data);
          await client.post(
            `/api/sessions/${encodeURIComponent(saved.sessionId)}/flag`,
            { name: "archived", on: input.type === "session.archive" },
            okResponseSchema,
          );
        });
        return;

      case "session.close": {
        const session = sessions.get(input.sessionId);
        if (session) {
          session.close();
          sessions.delete(input.sessionId);
        }
        emit({ type: "session.closed", sessionId: input.sessionId });
        emit({ type: "request.completed", requestId: input.requestId });
        return;
      }

      default:
        return;
    }
  };

  const handleInput = async (input: ProviderInput): Promise<void> => {
    switch (input.type) {
      case "catalog":
        try {
          const catalog = await loadCatalog(input.cwd);
          emit({ type: "catalog", requestId: input.requestId, catalog });
        } catch (error) {
          failRequest(input.requestId, error);
        }
        return;

      case "sessions":
        try {
          const items = await listFreehandSessions(client, input);
          emit({ type: "sessions", requestId: input.requestId, sessions: items });
        } catch (error) {
          failRequest(input.requestId, error);
        }
        return;

      case "session.open":
        try {
          const catalog = cachedCatalog ?? (await loadCatalog(input.config.cwd));
          const session = new FreehandSession({
            id: input.sessionId,
            client,
            config: input.config,
            catalog,
            capabilities,
            emit,
          });
          sessions.set(input.sessionId, session);
          await session.open(input);
        } catch (error) {
          sessions.delete(input.sessionId);
          failRequest(input.requestId, error, input.sessionId);
        }
        return;

      default:
        await handleSessionAction(input);
    }
  };

  return {
    version: 1,
    capabilities,
    async send(input: ProviderInput) {
      void handleInput(input);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async close() {
      for (const session of sessions.values()) {
        session.close();
      }
      sessions.clear();
      await client.close();
    },
  };
}
