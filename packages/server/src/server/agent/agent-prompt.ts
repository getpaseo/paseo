import { resolveAgentTitle } from "./agent-projections.js";
import {
  prepareAuthoredMessage,
  type AgentMessageDelivery,
  type AgentPromptSource,
} from "./agent-messages/index.js";
import type { DirectSendResult } from "./agent-messages/delivery.js";
import type { Logger } from "pino";

import type { UploadedImage, UserMessageAuthor } from "@getpaseo/protocol/agent-types";
import type { ActiveTurnBehavior, AgentAttachment } from "@getpaseo/protocol/messages";
import type { AgentPromptInput, AgentRunOptions } from "./agent-sdk-types.js";
import type { AgentManager, AgentPromptSubmissionOptions, ManagedAgent } from "./agent-manager.js";
import { ForegroundPromptStart } from "./agent-run-state.js";
import type { AgentStorage } from "./agent-storage.js";
import { ensureAgentLoaded } from "./agent-loading.js";
import { isStaleProviderSessionError } from "./stale-provider-session-error.js";
import {
  OWNER_PERMISSIONS,
  type DaemonCaller,
  type DaemonPermission,
} from "../authorization/index.js";

export type AgentUnarchiveController = Pick<AgentManager, "notifyAgentState" | "unarchiveSnapshot">;

export type AgentRunController = Pick<
  AgentManager,
  | "getAgent"
  | "tryRunOutOfBand"
  | "hasInFlightRun"
  | "reloadStalePluginSession"
  | "replaceAgentRun"
  | "steerOrReplaceActiveTurn"
  | "streamAgent"
> & {
  reloadAgentSession(
    agentId: string,
    overrides?: undefined,
    options?: { caller?: DaemonCaller },
  ): Promise<unknown>;
};

export class AgentTurnBusyError extends Error {}

/** The turn a steer targeted ended or changed before the provider took the steer. */
export class AgentTurnChangedError extends Error {}

/** The agent's provider has no such session mode, so no retry can succeed. */
export class AgentModeUnavailableError extends Error {}

/** The provider took a queued prompt and then refused to start a turn with it. */
export class AgentTurnStartRejectedError extends Error {}

export interface StartAgentRunOptions {
  idleOnly?: boolean;
  /** Skip plugin-reload lifecycle checks when caller already holds the agent lifecycle lock. */
  skipPluginReload?: boolean;
  admit?: () => boolean;
  /** Called after selecting the run, before consuming its events. */
  onDispatch?: (disposition: PromptDispatchDisposition) => void;
  replaceRunning?: boolean;
  activeTurnBehavior?: ActiveTurnBehavior;
  runOptions?: AgentRunOptions;
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
  /** The account behind each person's message, keyed by message id; recorded on its timeline row. */
  authorsByMessageId?: ReadonlyMap<string, UserMessageAuthor>;
  /** Ask the provider to deny permissions blocking this steer. */
  clearPendingPermissions?: boolean;
  /** Exclusive switch reservation token handed off from `switchAgentProvider` into `streamAgent`. */
  switchReservationToken?: string;
  caller?: DaemonCaller;
}

/** What the daemon records about a prompt's rows in the timeline; never forwarded to providers. */
type TimelineMetadataOptions = Pick<
  StartAgentRunOptions,
  "uploadedImages" | "uploadedImagesByMessageId" | "authorsByMessageId"
>;

function toSubmissionOptions(
  runOptions: AgentRunOptions | undefined,
  { uploadedImages, uploadedImagesByMessageId, authorsByMessageId }: TimelineMetadataOptions,
  caller?: DaemonCaller,
): AgentPromptSubmissionOptions | undefined {
  const hasImages = Boolean(uploadedImages && uploadedImages.length > 0);
  const hasPerMessageImages = Boolean(
    uploadedImagesByMessageId && uploadedImagesByMessageId.size > 0,
  );
  const hasAuthors = Boolean(authorsByMessageId && authorsByMessageId.size > 0);
  if (!hasImages && !hasPerMessageImages && !hasAuthors && !caller) {
    return runOptions;
  }
  return {
    ...runOptions,
    ...(hasImages ? { uploadedImages } : {}),
    ...(hasPerMessageImages ? { uploadedImagesByMessageId } : {}),
    ...(hasAuthors ? { authorsByMessageId } : {}),
    ...(caller ? { caller } : {}),
  };
}

export type PromptDispatchDisposition = "out_of_band" | "steered" | "turn_started";

/** A dispatched prompt. A started turn carries its sender's start outcome. */
export type PromptDispatchResult =
  | { disposition: "turn_started"; started: Promise<void> }
  | { disposition: Exclude<PromptDispatchDisposition, "turn_started"> };

async function steerOrReplaceActiveRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
  promptStart: ForegroundPromptStart,
): Promise<
  | { disposition: "steered" }
  | {
      disposition: "turn_started";
      iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>;
    }
  | null
> {
  if (options?.activeTurnBehavior !== "steer") {
    return null;
  }
  const submissionOptions = toSubmissionOptions(options.runOptions, options, options.caller);
  const steerOptions =
    submissionOptions || options.clearPendingPermissions || options.replaceRunning === false
      ? {
          ...submissionOptions,
          ...(options.clearPendingPermissions ? { clearPendingPermissions: true } : {}),
          ...(options.replaceRunning === false ? { allowReplace: false } : {}),
        }
      : undefined;
  const result = await agentManager.steerOrReplaceActiveTurn(
    agentId,
    prompt,
    steerOptions,
    promptStart,
  );
  if (result.status === "steered") {
    return { disposition: "steered" };
  }
  if (result.status === "busy") {
    throw new AgentTurnBusyError(`Agent ${agentId} is running`);
  }
  if (result.status === "replaced") {
    return { disposition: "turn_started", iterator: result.iterator };
  }
  return null;
}

async function startOrReplaceRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  options: StartAgentRunOptions | undefined,
  promptStart: ForegroundPromptStart,
): Promise<{
  iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>;
  replaced: boolean;
}> {
  const submissionOptions = toSubmissionOptions(
    options?.runOptions,
    options ?? {},
    options?.caller,
  );
  const replaced = Boolean(options?.replaceRunning && agentManager.hasInFlightRun(agentId));
  const iterator = replaced
    ? await agentManager.replaceAgentRun(agentId, prompt, submissionOptions, promptStart)
    : agentManager.streamAgent(agentId, prompt, submissionOptions, promptStart);
  return { iterator, replaced };
}

async function drainAgentRunIterator(
  iterator: AsyncGenerator<import("./agent-sdk-types.js").AgentStreamEvent>,
): Promise<void> {
  for await (const _ of iterator) {
    // Events are broadcast via AgentManager subscribers.
  }
}

async function startAgentRunWithPluginRecovery(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options: StartAgentRunOptions | undefined,
  promptStart: ForegroundPromptStart,
): Promise<PromptDispatchResult> {
  if (options?.skipPluginReload) {
    return await startAgentRunInner(agentManager, agentId, prompt, logger, options, promptStart);
  }
  try {
    await agentManager.reloadStalePluginSession(agentId);
    return await startAgentRunInner(agentManager, agentId, prompt, logger, options, promptStart);
  } catch (error) {
    if (!isStaleProviderSessionError(error)) throw error;
    logger.info({ agentId, err: error }, "Provider session went stale; reopening from persistence");
    // The live session belongs to a retired plugin runtime. Reload swaps in a
    // fresh session on the current runtime while preserving history and labels.
    await agentManager.reloadAgentSession(
      agentId,
      undefined,
      options?.caller ? { caller: options.caller } : undefined,
    );
    return await startAgentRunInner(agentManager, agentId, prompt, logger, options, promptStart);
  }
}

export async function startAgentRun(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options?: StartAgentRunOptions,
): Promise<PromptDispatchResult> {
  const snapshot = agentManager.getAgent(agentId);
  logger.trace(
    {
      agentId,
      provider: snapshot?.provider,
      providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
      turnId: snapshot?.activeForegroundTurnId ?? undefined,
      promptType: typeof prompt === "string" ? "string" : "structured",
      hasRunOptions: Boolean(options?.runOptions),
      replaceRunning: Boolean(options?.replaceRunning),
    },
    "agent.session.start_stream.request",
  );
  // Out-of-band commands (e.g. /goal pause) must run WITHOUT canceling an
  // in-flight turn — replaceAgentRun would interrupt the running turn. The
  // intercept lives at this layer so it covers every prompt entrypoint.
  const admit = options?.admit;
  const admitCommand = admit
    ? () => {
        if (!admit()) throw new Error("Queued agent message was withdrawn");
      }
    : undefined;
  if (
    await agentManager.tryRunOutOfBand(
      agentId,
      prompt,
      toSubmissionOptions(options?.runOptions, options ?? {}, options?.caller),
      admitCommand,
    )
  ) {
    options?.onDispatch?.("out_of_band");
    return { disposition: "out_of_band" };
  }
  const promptStart = new ForegroundPromptStart(agentId, admit, options?.switchReservationToken);
  try {
    return await startAgentRunWithPluginRecovery(
      agentManager,
      agentId,
      prompt,
      logger,
      options,
      promptStart,
    );
  } catch (error) {
    promptStart.end();
    throw error;
  }
}

async function startAgentRunInner(
  agentManager: AgentRunController,
  agentId: string,
  prompt: AgentPromptInput,
  logger: Logger,
  options: StartAgentRunOptions | undefined,
  promptStart: ForegroundPromptStart,
): Promise<PromptDispatchResult> {
  const snapshot = agentManager.getAgent(agentId);
  const steered = options?.idleOnly
    ? null
    : await steerOrReplaceActiveRun(agentManager, agentId, prompt, options, promptStart);
  if (
    options?.idleOnly &&
    agentManager.hasInFlightRun(agentId, {
      ignoreSwitchReservationToken: options.switchReservationToken,
    })
  ) {
    throw new AgentTurnBusyError(`Agent ${agentId} is running`);
  }
  if (steered?.disposition === "steered") {
    options?.onDispatch?.("steered");
    return steered;
  }
  const { iterator, replaced } = steered
    ? { iterator: steered.iterator, replaced: true }
    : await startOrReplaceRun(agentManager, agentId, prompt, options, promptStart);
  logger.trace(
    {
      agentId,
      provider: snapshot?.provider,
      providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
      shouldReplace: replaced,
    },
    "agent.session.start_stream.iterator_returned",
  );
  options?.onDispatch?.("turn_started");
  void (async () => {
    try {
      try {
        await drainAgentRunIterator(iterator);
      } catch (error) {
        if (!isStaleProviderSessionError(error)) throw error;
        logger.info(
          { agentId, err: error },
          "Provider session went stale; reopening from persistence",
        );
        await agentManager.reloadAgentSession(
          agentId,
          undefined,
          options?.caller ? { caller: options.caller } : undefined,
        );
        const retry = await startOrReplaceRun(agentManager, agentId, prompt, options, promptStart);
        await drainAgentRunIterator(retry.iterator);
      }
      logger.trace(
        {
          agentId,
          provider: snapshot?.provider,
          providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
        },
        "agent.session.iterator.drained",
      );
    } catch (error) {
      logger.trace(
        {
          agentId,
          provider: snapshot?.provider,
          providerSessionId: snapshot?.persistence?.sessionId ?? undefined,
          err: error,
        },
        "agent.session.iterator.error",
      );
      logger.error({ err: error, agentId }, "Agent stream failed");
    } finally {
      promptStart.end();
    }
  })();
  return { disposition: "turn_started", started: promptStart.started };
}

/**
 * Clear the archived flag from a stored agent record.
 * Shared across Session (app/WS), MCP, and CLI so every surface that acts on
 * an archived agent unarchives it the same way.
 */
export async function unarchiveAgentState(
  _agentStorage: AgentStorage,
  agentManager: AgentUnarchiveController,
  agentId: string,
  updates?: { workspaceId?: string; labels?: Record<string, string | null> },
): Promise<boolean> {
  const unarchived = await agentManager.unarchiveSnapshot(agentId, updates);
  if (!unarchived) return false;
  agentManager.notifyAgentState(agentId);
  return true;
}

export interface SendPromptToAgentParams {
  idleOnly?: boolean;
  admit?: StartAgentRunOptions["admit"];
  /** Awaited after the agent is loaded and its mode is set, before the prompt is handed to a run. */
  beforeDispatch?: () => Promise<void>;
  onDispatch?: StartAgentRunOptions["onDispatch"];
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  agentId: string;
  /** Prompt to dispatch to the provider (may include image blocks or wrapped text). */
  prompt: AgentPromptInput;
  /** Daemon timeline metadata for uploaded image attachments; never forwarded to providers. */
  uploadedImages?: readonly UploadedImage[];
  /** Per-message uploaded images for multi-row queued batches so images never leak across rows. */
  uploadedImagesByMessageId?: ReadonlyMap<string, readonly UploadedImage[]>;
  /** The account behind each person's message, keyed by message id; recorded on its timeline row. */
  authorsByMessageId?: ReadonlyMap<string, UserMessageAuthor>;
  source?: AgentPromptSource;
  messageId?: string;
  activeTurnBehavior?: ActiveTurnBehavior;
  /** Override whether an active turn that cannot steer may be interrupted/replaced. */
  replaceRunning?: boolean;
  runOptions?: AgentRunOptions;
  /** Optional mode to set on the agent before the run starts. */
  sessionMode?: string;
  /**
   * Default true. When false, archived agents are skipped instead of being
   * unarchived. Use false for system-injected prompts (chat mentions,
   * schedule fires, notify-on-finish).
   */
  unarchive?: boolean;
  /** See {@link StartAgentRunOptions.clearPendingPermissions}. */
  clearPendingPermissions?: boolean;
  caller?: DaemonCaller;
  logger: Logger;
}

/** A prompt that does not wait its turn. */
export interface SendDirectPromptParams extends SendPromptToAgentParams {
  agentMessages: Pick<AgentMessageDelivery, "sendDirect">;
  /** The account that sent this prompt. Leave unset for agents and the daemon itself. */
  author?: UserMessageAuthor;
  /** Raw message text when the caller has it, used if queueing behind a boundary. */
  text?: string;
  /** Raw message attachments when the caller has them, used if queueing behind a boundary. */
  attachments?: readonly AgentAttachment[];
  /** The sender's identity for retries of `messageId` when queued behind a boundary. */
  fingerprint?: string;
  /** Resumes a turn the daemon's restart cut off, so queued messages stay behind it. */
  resumesTurn?: boolean;
}

export type SendDirectPromptResult = DirectSendResult<PromptDispatchResult>;

export interface StartCreatedAgentInitialPromptParams {
  agentStorage: AgentStorage;
  agentManager: AgentManager;
  agentId: string;
  snapshot?: ManagedAgent;
  prompt: AgentPromptInput | null;
  uploadedImages?: readonly UploadedImage[];
  source?: AgentPromptSource;
  /** The account that sent the initial prompt. Leave unset for agents and the daemon itself. */
  author?: UserMessageAuthor;
  caller?: DaemonCaller;
  runOptions?: AgentRunOptions;
  logger: Logger;
}

/**
 * Outer bound on a run reaching "started" after dispatch.
 * Leave time for preparation and Codex's 90-second turn/start request.
 * DaemonClient.sendAgentMessage waits longer so it can receive this error.
 */
const AGENT_RUN_START_TIMEOUT_MS = 120_000;

export async function waitForAgentRunStartWithTimeout(
  agentManager: Pick<AgentManager, "getAgent">,
  agentId: string,
  started: Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  const provider = agentManager.getAgent(agentId)?.provider ?? "provider";
  const startAbort = new AbortController();
  const startTimeout = setTimeout(
    () =>
      startAbort.abort(
        new Error(
          `${provider} run did not start within ${AGENT_RUN_START_TIMEOUT_MS / 1000} seconds (phase: run start)`,
        ),
      ),
    AGENT_RUN_START_TIMEOUT_MS,
  );

  const abortSignal = signal ? AbortSignal.any([startAbort.signal, signal]) : startAbort.signal;
  let onAbort: (() => void) | null = null;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(createStartAbortError(abortSignal.reason));
    if (abortSignal.aborted) onAbort();
    else abortSignal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    await Promise.race([started, aborted]);
  } finally {
    clearTimeout(startTimeout);
    if (onAbort) abortSignal.removeEventListener("abort", onAbort);
  }
}

/**
 * The start wait for a queued prompt. A refused start means the prompt was not delivered; a
 * timed out one stays an abort, since the provider may still run it.
 */
export async function waitForQueuedRunStart(
  agentManager: Pick<AgentManager, "getAgent">,
  agentId: string,
  started: Promise<void>,
): Promise<void> {
  try {
    await waitForAgentRunStartWithTimeout(agentManager, agentId, started);
  } catch (error) {
    if (!(error instanceof Error) || error.name === "AbortError") throw error;
    throw new AgentTurnStartRejectedError(error.message, { cause: error });
  }
}

function createStartAbortError(reason: unknown): Error {
  let message = "wait_for_agent_start aborted";
  if (typeof reason === "string") message = reason;
  else if (reason instanceof Error) message = reason.message;
  return Object.assign(new Error(message), { name: "AbortError" });
}

async function resolvePromptSource(
  source: AgentPromptSource | undefined,
  manager: Pick<AgentManager, "getAgent">,
  storage: AgentStorage,
): Promise<AgentPromptSource | undefined> {
  if (!source || source.kind === "change-request-update" || source.title) return source;
  const title = resolveAgentTitle(
    await storage.get(source.agentId),
    manager.getAgent(source.agentId),
  )?.trim();
  return title ? { ...source, title } : source;
}

/**
 * Full send-prompt orchestration: (optional unarchive) → load → (optional
 * mode change) → start run.
 *
 * Every surface that sends a prompt to an agent (Session/WS, MCP, CLI-through-MCP,
 * chat mentions, notify-on-finish) MUST go through this so behavior can never
 * drift between them.
 *
 * The prompt does not wait in the agent's message queue and does not sweep queued messages:
 * existing queued items stay in the queue until the turn settles or are explicitly promoted.
 *
 * When `unarchive` is false and the agent is archived, the call is a silent
 * no-op (returns the normal turn-start disposition) — the agent is not run.
 */
export async function sendPromptToAgent(
  params: SendDirectPromptParams,
): Promise<SendDirectPromptResult> {
  const {
    agentMessages,
    source,
    author,
    messageId,
    text,
    attachments,
    fingerprint,
    resumesTurn,
    ...send
  } = params;
  return agentMessages.sendDirect(
    {
      recipientId: params.agentId,
      prompt: params.prompt,
      text,
      attachments,
      uploadedImages: params.uploadedImages,
      source: await resolvePromptSource(source, params.agentManager, params.agentStorage),
      author,
      messageId,
      sessionMode: params.sessionMode,
      activeTurnBehavior: params.activeTurnBehavior === "steer" ? "steer" : "interrupt",
      clearPendingPermissions: params.clearPendingPermissions,
      fingerprint,
      unarchive: params.unarchive,
      onDispatch: params.onDispatch,
      resumesTurn,
    },
    (joined) =>
      sendPreparedPromptToAgent({
        ...send,
        prompt: joined.prompt,
        uploadedImages: joined.uploadedImages,
        ...(joined.authorsByMessageId.size > 0
          ? { authorsByMessageId: joined.authorsByMessageId }
          : {}),
        sessionMode: joined.sessionMode,
        unarchive: joined.unarchive,
        runOptions: joined.messageId
          ? { ...send.runOptions, clientMessageId: joined.messageId }
          : send.runOptions,
      }),
  );
}

function intersectDaemonPermissions(
  lists: readonly (readonly DaemonPermission[])[],
): DaemonPermission[] {
  if (lists.length === 0) return [];
  const [first, ...rest] = lists;
  return first!.filter((permission) => rest.every((list) => list.includes(permission)));
}

/**
 * Attribute a delivered queued batch from its entries:
 * - Single human account across every entry -> that account (with its current permissions).
 * - Multiple distinct accounts -> "system" with permissions intersected across the batch.
 * - Mixed human and unauthored entries -> "system" with empty permissions.
 * - No human authors -> undefined.
 */
export function resolveQueuedBatchCaller(
  batch: {
    recipientId: string;
    messageIds: readonly string[];
    authorsByMessageId: ReadonlyMap<string, UserMessageAuthor>;
  },
  getAccountPermissions?: (accountId: string) => readonly DaemonPermission[],
): DaemonCaller | undefined {
  if (batch.messageIds.length === 0 || batch.authorsByMessageId.size === 0) {
    return undefined;
  }
  const accountIds = new Set<string>();
  let hasUnauthored = false;
  for (const id of batch.messageIds) {
    const author = batch.authorsByMessageId.get(id);
    if (!author) {
      hasUnauthored = true;
      break;
    }
    accountIds.add(author.accountId);
  }
  const origin = { agentId: batch.recipientId };
  if (hasUnauthored) {
    return { accountId: "system", permissions: [], origin };
  }
  const permissionsFor = (accountId: string): readonly DaemonPermission[] | undefined => {
    if (getAccountPermissions) return getAccountPermissions(accountId);
    if (accountId === "owner") return OWNER_PERMISSIONS;
    return undefined;
  };
  const uniqueAccountIds = [...accountIds];
  if (uniqueAccountIds.length === 1) {
    const accountId = uniqueAccountIds[0]!;
    const permissions = permissionsFor(accountId);
    return {
      accountId,
      ...(permissions !== undefined ? { permissions } : {}),
      origin,
    };
  }
  const permissionLists = uniqueAccountIds.map((accountId) => permissionsFor(accountId) ?? []);
  return {
    accountId: "system",
    permissions: intersectDaemonPermissions(permissionLists),
    origin,
  };
}

/** Dispatch daemon-prepared context without reclassifying it as human input. */
export async function sendPreparedPromptToAgent(
  params: Omit<SendPromptToAgentParams, "source" | "messageId">,
): Promise<PromptDispatchResult> {
  const unarchive = params.unarchive ?? true;

  const record = await params.agentStorage.get(params.agentId);
  let archivedAtToRestore: string | null = null;
  if (record?.archivedAt) {
    if (!unarchive) {
      return { disposition: "turn_started", started: Promise.resolve() };
    }
    if (await unarchiveAgentState(params.agentStorage, params.agentManager, params.agentId)) {
      archivedAtToRestore = record.archivedAt;
    }
  }

  try {
    await ensureAgentLoaded(params.agentId, {
      agentManager: params.agentManager,
      agentStorage: params.agentStorage,
      ...(params.caller ? { caller: params.caller } : {}),
      logger: params.logger,
    });
  } catch (error) {
    // A send that could not load the agent leaves it where it was: still archived.
    // Concurrent sends share this load, so none of them holds a live session.
    if (archivedAtToRestore) {
      await params.agentManager.archiveSnapshot(params.agentId, archivedAtToRestore);
    }
    throw error;
  }

  if (params.idleOnly && params.agentManager.hasInFlightRun(params.agentId)) {
    throw new AgentTurnBusyError(`Agent ${params.agentId} is running`);
  }
  if (params.sessionMode) {
    try {
      await params.agentManager.setAgentMode(params.agentId, params.sessionMode);
    } catch (error) {
      // The provider refused the mode. If the session does not list it, no retry can succeed.
      params.agentManager.assertModeAvailable(params.agentId, params.sessionMode);
      throw error;
    }
  }

  await params.beforeDispatch?.();
  if (!params.idleOnly && params.admit?.() === false) {
    throw new Error("Queued agent message was withdrawn");
  }
  return await startAgentRun(params.agentManager, params.agentId, params.prompt, params.logger, {
    replaceRunning: params.replaceRunning ?? !params.idleOnly,
    idleOnly: params.idleOnly,
    admit: params.admit,
    onDispatch: params.onDispatch,
    activeTurnBehavior: params.activeTurnBehavior,
    clearPendingPermissions: params.clearPendingPermissions,
    runOptions: params.runOptions,
    uploadedImages: params.uploadedImages,
    uploadedImagesByMessageId: params.uploadedImagesByMessageId,
    authorsByMessageId: params.authorsByMessageId,
    ...(params.caller ? { caller: params.caller } : {}),
  });
}

export async function startCreatedAgentInitialPrompt(
  params: StartCreatedAgentInitialPromptParams,
): Promise<ManagedAgent> {
  const currentSnapshot = params.agentManager.getAgent(params.agentId) ?? params.snapshot ?? null;
  if (!currentSnapshot) {
    throw new Error(`Agent ${params.agentId} not found`);
  }

  if (params.prompt === null) {
    return currentSnapshot;
  }

  const delivery = prepareAuthoredMessage({
    prompt: params.prompt,
    source: await resolvePromptSource(params.source, params.agentManager, params.agentStorage),
    id: params.runOptions?.clientMessageId,
    author: params.author,
  });
  const dispatchResult = await startAgentRun(
    params.agentManager,
    params.agentId,
    delivery.prompt,
    params.logger,
    {
      runOptions: { ...params.runOptions, clientMessageId: delivery.messageId },
      uploadedImages: params.uploadedImages,
      authorsByMessageId: delivery.authorsByMessageId,
      ...(params.caller ? { caller: params.caller } : {}),
    },
  );

  if (dispatchResult.disposition === "turn_started") {
    await waitForAgentRunStartWithTimeout(
      params.agentManager,
      params.agentId,
      dispatchResult.started,
    );
  }

  const refreshedSnapshot = params.agentManager.getAgent(params.agentId) ?? params.snapshot ?? null;
  if (!refreshedSnapshot) {
    throw new Error(`Agent ${params.agentId} not found`);
  }
  return refreshedSnapshot;
}
