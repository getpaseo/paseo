import { parseTurnError } from "./turn-error.js";
import { isVersionAtLeast, parseSemverTriplet, readAgyVersion } from "./agy-cli.js";
import { createAntigravityInstallation } from "./installation.js";
import {
  runAcpProvider,
  type AcpModeMetadata,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import { mapToolCall, mapToolCallTimeline } from "./tool-calls.js";
import { createAntigravitySubagentObserver, resolveAntigravityAppDataDir } from "./subagents.js";
import {
  findInternalAntigravitySessionIds,
  SWARM_WORKTREE_PATH_RE,
} from "./subagent-transcript.js";

const legacySession = z.object({
  version: z.literal(1),
  data: z.object({ conversationId: z.string().min(1) }),
});
const systemPromptCapability = z.object({
  antigravity: z.object({ systemPrompt: z.object({ append: z.literal(true) }) }),
});

// agy 1.5.13+ advertises these built-in commands and its invocable skills in one ACP list.
const builtInCommands = new Set([
  "goal",
  "compact",
  "schedule",
  "browser",
  "plan",
  "grill-me",
  "teamwork",
  "learn",
  "boost",
  "usage",
]);

// ACP modes carry no permission tier, and constrained agents cannot launch an unclassified mode.
// As of agy 1.5.25, plan only adds planning instructions: it asks before edits and commands like
// default does and runs them once approved, so it is "safe" rather than the read-only "planning".
// auto is "dangerous" because it writes files outside the workspace without asking, while staying
// attended (isUnattended: false) with neutral display color so warning color remains reserved for
// unattended full-access.
const modeMetadata: Readonly<Record<string, AcpModeMetadata>> = {
  default: { permissionTier: "safe", icon: "Shield" },
  plan: { permissionTier: "safe", icon: "ShieldEllipsis" },
  "accept-edits": { permissionTier: "moderate", icon: "ShieldPlus" },
  auto: { permissionTier: "dangerous", isUnattended: false, icon: "ShieldAlert" },
};

const fullAccessMode = {
  id: "full-access",
  label: "Full access",
  description: "Approve tool requests without asking.",
  icon: "ShieldOff",
  colorTier: "dangerous",
  permissionTier: "dangerous",
} as const;

function extractPersistenceSessionId(persistence: { data?: unknown } | undefined): string | null {
  const data = persistence?.data;
  if (typeof data !== "object" || data === null || Array.isArray(data)) return null;
  const record = data as Record<string, unknown>;
  const id = record.sessionId ?? record.conversationId;
  return typeof id === "string" && id.trim().length > 0 ? id.trim() : null;
}

const antigravity: AcpTransformer = {
  createSessionObserver: createAntigravitySubagentObserver,
  async sessions(sessions, { launch }) {
    if (sessions.length === 0) return [...sessions];
    const appDataDir = launch ? resolveAntigravityAppDataDir(launch) : null;
    const candidates = sessions.flatMap((session) => {
      const sessionId = extractPersistenceSessionId(session.persistence);
      return sessionId ? [{ sessionId, cwd: session.cwd }] : [];
    });
    const internalIds = appDataDir
      ? await findInternalAntigravitySessionIds(appDataDir, candidates)
      : new Set<string>();
    return sessions.filter((session) => {
      if (SWARM_WORKTREE_PATH_RE.test(session.cwd)) return false;
      const sessionId = extractPersistenceSessionId(session.persistence);
      return !sessionId || !internalIds.has(sessionId);
    });
  },
  command(command) {
    return { ...command, kind: builtInCommands.has(command.name) ? "command" : "skill" };
  },
  toolCall: mapToolCall,
  toolCallTimeline: mapToolCallTimeline,
  turnEnd({ stopReason, lastAssistantMessage }) {
    if (stopReason !== "end_turn" || !lastAssistantMessage) return null;
    const message = parseTurnError(lastAssistantMessage);
    return message ? { state: "failed", error: { message } } : null;
  },
  sessionOpen({ persistence, systemPrompt, agentMetadata }) {
    // COMPAT(antigravityStreamJson): added in v0.16.2, remove after 2027-11-19.
    const saved = legacySession.safeParse(persistence);
    return {
      sessionId: saved.success ? saved.data.data.conversationId : undefined,
      metadata:
        systemPrompt && systemPromptCapability.safeParse(agentMetadata).success
          ? { antigravity: { systemPrompt: { append: systemPrompt } } }
          : undefined,
    };
  },
  async configure(change, { apply, catalog }) {
    // COMPAT(antigravityStreamJson): added in v0.16.2, remove after 2027-11-19.
    if (change.target === "model" && change.value) {
      const legacyModel = /^(.*)-(xhigh|high|medium|low|minimal)$/.exec(change.value);
      if (legacyModel) {
        const { models } = catalog();
        const [, model, effort] = legacyModel;
        if (
          !models.some((option) => option.id === change.value) &&
          models.some((option) => option.id === model)
        ) {
          await apply({ target: "model", value: model });
          if (catalog().thinkingOptions?.some((option) => option.id === effort)) {
            await apply({ target: "thinking", value: effort });
          }
          return "handled";
        }
      }
    }
    return "pass";
  },
};

const MIN_AGY_VERSION = [1, 5, 1] as const;
const MIN_AGY_VERSION_LABEL = "1.5.1";

// agy 1.5.14 reads its sign-in from a token file when any of these is set, and from the OS keyring
// otherwise. https://github.com/google-antigravity/antigravity-cli/issues/1336
const sshSessionVariables = ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"];

/**
 * Report rows that say whether agy runs in an SSH session, because that decides which sign-in it
 * uses. The report does not wrap, so each row stays short enough to read without scrolling.
 */
function describeSignIn(env: Readonly<Record<string, string>>): string {
  const variable = sshSessionVariables.find((name) => env[name]);
  return variable
    ? `SSH session: yes (${variable})\nSign-in: can differ from agy outside SSH`
    : "SSH session: no\nSign-in: can differ from agy over SSH";
}

// agy 1.5.21 relays a subagent's or workflow worker's approval-gated tool calls onto the parent
// session as `<child-session-uuid>:<call-id>`, and leaves them out of session/load. The parent's
// own calls are `call_<id>`. https://github.com/getpaseo/paseo/issues/11541
const relayedSubagentToolCallId =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:.+$/i;

export function antigravityLoadReplayEndsAtResponse(
  agentInfo: { name: string; version: string } | null | undefined,
): boolean {
  if (agentInfo?.name !== "Antigravity ACP Server") return false;
  // Accept optional semver prerelease/build suffix (e.g. 1.5.30-beta.1) as well as bare x.y.z.
  const version = /^(\d+)\.(\d+)\.(\d+)(?:[-+].+)?$/.exec(agentInfo.version);
  if (!version) return false;
  const [, major, minor, patch] = version.map(Number);
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 15)));
}

export function createAntigravityProvider(): ProviderRegistration {
  const provider = runAcpProvider({
    id: "antigravity",
    label: "Antigravity",
    description: "Antigravity CLI on your host",
    icon: "icon.svg",
    command: ["agy", "acp"],
    acpOptions: {
      // agy 1.5.14 lists thinking options for the selected model only, and none for Orchestrator.
      perModelThinkingOptions: true,
      waitForInitialCommands: true,
      // COMPAT(antigravityLateLoadReplay): added in v0.18.0, remove once agy >=1.5.15 is required.
      loadReplayQuietPeriodMs: 200,
      loadReplayEndsAtResponse: antigravityLoadReplayEndsAtResponse,
      includeToolCall: (toolCall) => !relayedSubagentToolCallId.test(toolCall.id),
      // COMPAT(antigravityAcpV1DeferredTurn): added in v0.18.0, remove once Antigravity CLI supports ACP v2 state_update.
      deferTurnOnRunningTools: {
        keepsTurnOpen(toolCall) {
          const input = toolCall.input;
          if (typeof input !== "object" || input === null || Array.isArray(input)) return true;
          if (input.IsDaemon === true) return false;

          // agy leaves recurring schedules in progress after registering them.
          const recurringSchedule =
            toolCall.name === "schedule" &&
            typeof input.CronExpression === "string" &&
            input.CronExpression.trim().length > 0;
          return !recurringSchedule;
        },
        // agy takes a session/prompt sent during a turn into that turn: it answers the pending
        // prompt with end_turn and carries on under the new one.
        steerPendingPrompt: true,
      },
      autoAcceptMode: {
        mode: fullAccessMode,
        nativeMode: "default",
        default: true,
      },
      modeMetadata,
    },
    transformers: [antigravity],
  });
  return {
    ...provider,
    docsUrl: "https://paseo.sh/docs/supported-providers/antigravity#troubleshooting",
    installation: createAntigravityInstallation(),
    async status({ launch }) {
      if (!launch) {
        return {
          available: false,
          diagnostic: `Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.`,
        };
      }
      // A sign-in problem can stop ACP from starting, so the report says which sign-in either way.
      const signIn = describeSignIn(launch.env);
      let version: string | undefined;
      try {
        version = await readAgyVersion(launch);
      } catch {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${signIn}`,
        };
      }
      if (!version) {
        return {
          available: false,
          diagnostic: `Antigravity CLI did not report its version. Install Antigravity ${MIN_AGY_VERSION_LABEL} or later.\n${signIn}`,
        };
      }
      const parsed = parseSemverTriplet(version);
      if (parsed && !isVersionAtLeast(parsed, MIN_AGY_VERSION)) {
        return {
          available: false,
          diagnostic: `Antigravity CLI ${version} is older than ${MIN_AGY_VERSION_LABEL}. Update Antigravity CLI to ${MIN_AGY_VERSION_LABEL} or later (earlier versions restrict model access for ACP clients).\n${signIn}`,
        };
      }
      return { available: true, diagnostic: signIn };
    },
  };
}
