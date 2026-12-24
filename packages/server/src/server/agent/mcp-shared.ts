import { z } from "zod";
import type { Logger } from "pino";

import {
  AGENT_MODE_PERMISSION_TIERS,
  type AgentPermissionRequest,
  type AgentProvider,
} from "./agent-sdk-types.js";
import type { AgentManager, ManagedAgent, WaitForAgentResult } from "./agent-manager.js";
import { curateAgentActivity } from "./activity-curator.js";
import { selectItemsByProjectedLimit } from "./timeline-projection.js";
import type { AgentStorage, StoredAgentRecord } from "./agent-storage.js";
import { serializeAgentSnapshot } from "../messages.js";
import { StoredScheduleSchema } from "@getpaseo/protocol/schedule/types";

export const CreateAgentSettingsInputSchema = z
  .object({
    modeId: z.string().optional().describe("Session mode to configure before the first run."),
    thinkingOptionId: z.string().optional().describe("Thinking option ID."),
    features: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Provider-specific feature values, for example { fast_mode: true } for Codex."),
    systemPrompt: z
      .string()
      .optional()
      .describe("Optional system prompt applied to the new agent."),
  })
  .strict();

export function normalizeSystemPrompt(prompt?: string): string | undefined {
  return prompt?.trim() || undefined;
}

export const AgentProviderEnum = z.string();

export const AgentStatusEnum = z.enum(["initializing", "idle", "running", "error", "closed"]);

export const ProviderModeSchema = z
  .object({
    id: z.string(),
    label: z.string().nullish(),
    description: z.string().nullish(),
    icon: z.string().nullish(),
    colorTier: z.string().nullish(),
    permissionTier: z.enum(AGENT_MODE_PERMISSION_TIERS).nullish(),
    isUnattended: z.boolean().nullish(),
  })
  .passthrough();

export const ProviderSummarySchema = z
  .object({
    id: z.string(),
    label: z.string().nullish(),
    description: z.string().nullish(),
    enabled: z.boolean().optional().default(true),
    modes: z.array(ProviderModeSchema).nullish(),
    status: z.string(),
    error: z.string().optional(),
  })
  .passthrough();

export const AgentSelectOptionSchema = z
  .object({
    id: z.string(),
    label: z.string().nullish(),
    description: z.string().nullish(),
    isDefault: z.boolean().nullish(),
    metadata: z.record(z.string(), z.unknown()).nullish(),
  })
  .passthrough();

export const AgentModelSchema = z
  .object({
    provider: z.string(),
    id: z.string(),
    label: z.string().nullish(),
    description: z.string().nullish(),
    isDefault: z.boolean().nullish(),
    metadata: z.record(z.string(), z.unknown()).nullish(),
    thinkingOptions: z.array(AgentSelectOptionSchema).nullish(),
    defaultThinkingOptionId: z.string().nullish(),
  })
  .passthrough();

// 30 seconds - surface friendly message before SDK tool timeout (~60s)
export const AGENT_WAIT_TIMEOUT_MS = 30000;

export interface ResolvedProviderModel {
  provider: AgentProvider;
  model: string | undefined;
}

export function resolveRequiredProviderModel(
  providerValue: string,
): Required<ResolvedProviderModel> {
  const providerInput = providerValue.trim();
  const slashIndex = providerInput.indexOf("/");
  if (slashIndex <= 0 || slashIndex === providerInput.length - 1) {
    throw new Error("provider must use the <provider>/<model> format");
  }

  const provider = providerInput.slice(0, slashIndex).trim();
  const model = providerInput.slice(slashIndex + 1).trim();
  if (!provider || !model) {
    throw new Error("provider must use the <provider>/<model> format");
  }

  return {
    provider: provider,
    model,
  };
}

export interface AgentWaitWithTimeoutResult extends WaitForAgentResult {
  /** The wait gave up while the agent was still working. */
  timedOut: boolean;
}

/**
 * Wraps agentManager.waitForAgentEvent with a self-imposed timeout.
 * Returns a friendly message when timeout occurs, rather than letting
 * the SDK tool timeout trigger a generic "tool failed" error.
 */
export async function waitForAgentWithTimeout(
  agentManager: AgentManager,
  agentId: string,
  options?: {
    signal?: AbortSignal;
    waitForActive?: boolean;
  },
): Promise<AgentWaitWithTimeoutResult> {
  const timeoutController = new AbortController();
  const combinedController = new AbortController();

  const timeoutId = setTimeout(() => {
    timeoutController.abort(new Error("wait timeout"));
  }, AGENT_WAIT_TIMEOUT_MS);

  const forwardAbort = (reason: unknown) => {
    if (!combinedController.signal.aborted) {
      combinedController.abort(reason);
    }
  };

  if (options?.signal) {
    if (options.signal.aborted) {
      forwardAbort(options.signal.reason);
    } else {
      options.signal.addEventListener("abort", () => forwardAbort(options.signal!.reason), {
        once: true,
      });
    }
  }

  timeoutController.signal.addEventListener(
    "abort",
    () => forwardAbort(timeoutController.signal.reason),
    { once: true },
  );

  try {
    const result = await agentManager.waitForAgentEvent(agentId, {
      signal: combinedController.signal,
      waitForActive: options?.waitForActive,
    });
    return { ...result, timedOut: false };
  } catch (error) {
    if (error instanceof Error && error.message === "wait timeout") {
      const snapshot = agentManager.getAgent(agentId);
      const timeline = await agentManager.getTimeline(agentId);
      const recent = selectItemsByProjectedLimit({
        items: timeline,
        direction: "tail",
        limit: 5,
      });
      const recentActivity = curateAgentActivity(recent.items);
      const waitedSeconds = Math.round(AGENT_WAIT_TIMEOUT_MS / 1000);
      const message = `Awaiting the agent timed out after ${waitedSeconds}s. This does not mean the agent failed - it is still running. Call get_agent_status to check on it, or continue with other work if you will receive a finish notification.\n\nRecent activity:\n${recentActivity}`;
      return {
        status: snapshot?.lifecycle ?? "idle",
        permission: null,
        lastMessage: message,
        timedOut: true,
      };
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
}

export function sanitizePermissionRequest(
  permission: AgentPermissionRequest,
): AgentPermissionRequest;
export function sanitizePermissionRequest(permission: null | undefined): null;
export function sanitizePermissionRequest(
  permission: AgentPermissionRequest | null | undefined,
): AgentPermissionRequest | null;
export function sanitizePermissionRequest(
  permission: AgentPermissionRequest | null | undefined,
): AgentPermissionRequest | null {
  if (!permission) {
    return null;
  }
  const sanitized: AgentPermissionRequest = { ...permission };
  if (sanitized.title === undefined) {
    delete sanitized.title;
  }
  if (sanitized.description === undefined) {
    delete sanitized.description;
  }
  if (sanitized.input === undefined) {
    delete sanitized.input;
  }
  if (sanitized.detail === undefined) {
    delete sanitized.detail;
  }
  if (sanitized.suggestions === undefined) {
    delete sanitized.suggestions;
  }
  if (sanitized.actions === undefined) {
    delete sanitized.actions;
  }
  if (sanitized.metadata === undefined) {
    delete sanitized.metadata;
  }
  return sanitized;
}

async function resolveAgentStorageRecord(
  agentStorage: AgentStorage,
  agentId: string,
  logger: Logger,
): Promise<StoredAgentRecord | null> {
  try {
    return (await agentStorage.get(agentId)) ?? null;
  } catch (error) {
    logger.error({ err: error, agentId }, "Failed to load agent record");
    return null;
  }
}

// Storage owns the archive timestamp, and a live snapshot cannot carry it: an
// archived agent is resumed back into memory to serve a history read (see the
// `purpose: "history"` resume in agent-loading), so presence in the manager is
// not evidence that the agent is active. Merge the stored record here, the same
// way the WebSocket path does in Session.enrichAgentPayload, rather than
// copying the value onto the managed agent, where it would be a second source
// of truth that unarchive has to remember to clear.
export async function serializeSnapshotWithMetadata(
  agentStorage: AgentStorage,
  snapshot: ManagedAgent,
  logger: Logger,
) {
  const record = await resolveAgentStorageRecord(agentStorage, snapshot.id, logger);
  return serializeAgentSnapshot(snapshot, {
    title: record?.title ?? null,
    archivedAt: record?.archivedAt ?? null,
  });
}

export function parseDurationString(input: string): number {
  const trimmed = input.trim();
  if (/^\d+$/.test(trimmed)) {
    return Number.parseInt(trimmed, 10) * 1000;
  }

  let totalMs = 0;
  let hasMatch = false;
  const regex = /(\d+)([smh])/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(trimmed)) !== null) {
    hasMatch = true;
    const value = Number.parseInt(match[1], 10);
    switch (match[2]) {
      case "s":
        totalMs += value * 1000;
        break;
      case "m":
        totalMs += value * 60 * 1000;
        break;
      case "h":
        totalMs += value * 60 * 60 * 1000;
        break;
    }
  }

  if (!hasMatch) {
    throw new Error(`Invalid duration format: ${input}. Use formats like: 5m, 30s, 1h, 2h30m`);
  }

  return totalMs;
}

export function toScheduleSummary(schedule: z.infer<typeof StoredScheduleSchema>) {
  const { runs: _runs, ...summary } = schedule;
  return summary;
}
