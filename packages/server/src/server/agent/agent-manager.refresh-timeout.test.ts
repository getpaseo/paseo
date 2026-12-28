import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { expect, test, vi } from "vitest";

import { createTestLogger } from "../../test-utils/test-logger.js";
import { createTempDirSync, removeTempDir } from "../../test-utils/temp-dir.js";
import { AgentManager } from "./agent-manager.js";
import { TestAgentStorage as AgentStorage } from "../test-utils/agent-storage.js";
import { startAgentRun } from "./agent-prompt.js";
import { switchProviderAndSend } from "./provider-switch-turn.js";
import type {
  AgentCapabilityFlags,
  AgentClient,
  AgentPersistenceHandle,
  AgentPromptInput,
  AgentRunResult,
  AgentSession,
  AgentSessionConfig,
  AgentStreamEvent,
} from "./agent-sdk-types.js";

/**
 * A refresh whose close times out leaves the old session in place.
 * The next message waits for that close: fulfill resumes once, reject does not.
 */

const logger = createTestLogger();

const CAPABILITIES: AgentCapabilityFlags = {
  supportsStreaming: false,
  supportsSessionPersistence: true,
  supportsSessionListing: true,
  supportsDynamicModes: false,
  supportsMcpServers: false,
  supportsReasoningStream: false,
  supportsToolInvocations: true,
  supportsRewindConversation: false,
  supportsRewindFiles: false,
  supportsRewindBoth: false,
};

class RefreshTimeoutSession implements AgentSession {
  readonly provider: string;
  readonly capabilities = CAPABILITIES;
  readonly id = randomUUID();
  closeStarted = false;
  outOfBandHandled = false;
  private readonly subscribers = new Set<(event: AgentStreamEvent) => void>();
  private turns = 0;
  private readonly closeGate: Promise<void>;
  private settleClose!: () => void;
  private failClose!: (error: Error) => void;

  constructor(
    private readonly config: AgentSessionConfig,
    private readonly closeBehavior: "finish" | "hang" | "defer",
  ) {
    this.provider = config.provider;
    this.closeGate = new Promise<void>((resolve, reject) => {
      this.settleClose = resolve;
      this.failClose = reject;
    });
  }

  releaseClose(): void {
    this.settleClose();
  }

  rejectClose(error: Error): void {
    this.failClose(error);
  }

  async run(): Promise<AgentRunResult> {
    return { sessionId: this.id, finalText: "", timeline: [] };
  }

  async startTurn(): Promise<{ turnId: string }> {
    if (this.closeStarted) {
      throw new Error("Claude session is closed");
    }
    const turnId = `turn-${this.id}-${++this.turns}`;
    setTimeout(() => {
      this.push({ type: "turn_started", provider: this.provider, turnId });
      this.push({ type: "turn_completed", provider: this.provider, turnId });
    }, 0);
    return { turnId };
  }

  subscribe(callback: (event: AgentStreamEvent) => void): () => void {
    this.subscribers.add(callback);
    return () => {
      this.subscribers.delete(callback);
    };
  }

  push(event: AgentStreamEvent): void {
    for (const callback of this.subscribers) callback(event);
  }

  async *streamHistory(): AsyncGenerator<AgentStreamEvent> {}

  async getRuntimeInfo() {
    return {
      provider: this.provider,
      sessionId: this.id,
      model: this.config.model ?? null,
      modeId: this.config.modeId ?? null,
    };
  }

  async getAvailableModes() {
    return [];
  }

  async getCurrentMode() {
    return null;
  }

  async setMode(): Promise<void> {}

  getPendingPermissions() {
    return [];
  }

  async respondToPermission(): Promise<void> {}

  describePersistence(): AgentPersistenceHandle | null {
    return { provider: this.provider, sessionId: this.id };
  }

  async interrupt(): Promise<void> {
    await new Promise(() => {});
  }

  tryHandleOutOfBand(prompt: AgentPromptInput) {
    if (prompt !== "/handled") return null;
    return {
      run: async () => {
        this.outOfBandHandled = true;
      },
    };
  }

  async close(): Promise<void> {
    this.closeStarted = true;
    if (this.closeBehavior === "hang") {
      await new Promise(() => {});
    }
    if (this.closeBehavior === "defer") {
      await this.closeGate;
    }
  }
}

class RefreshTimeoutClient implements AgentClient {
  readonly capabilities = CAPABILITIES;
  resumeSessionCalls = 0;
  readonly opened: RefreshTimeoutSession[] = [];

  private releaseResumeGate: () => void = () => undefined;
  resumeGate: Promise<void> = Promise.resolve();
  /** Resolves once a held resume is entered, so a test never waits on wall-clock time. */
  enteredResume: Promise<void> = Promise.resolve();
  private notifyResumeEntered: (() => void) | null = null;

  constructor(
    private readonly closeBehavior: "finish" | "hang" | "defer",
    readonly provider = "codex",
  ) {}

  holdResume(): void {
    this.resumeGate = new Promise<void>((resolve) => {
      this.releaseResumeGate = resolve;
    });
    this.enteredResume = new Promise<void>((resolve) => {
      this.notifyResumeEntered = resolve;
    });
  }

  releaseResume(): void {
    this.releaseResumeGate();
  }

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async fetchCatalog() {
    return { models: [], modes: [] };
  }

  async createSession(config: AgentSessionConfig): Promise<AgentSession> {
    const session = new RefreshTimeoutSession(config, this.closeBehavior);
    this.opened.push(session);
    return session;
  }

  async resumeSession(
    handle: AgentPersistenceHandle,
    config?: Partial<AgentSessionConfig>,
  ): Promise<AgentSession> {
    this.resumeSessionCalls += 1;
    this.notifyResumeEntered?.();
    this.notifyResumeEntered = null;
    await this.resumeGate;
    const session = new RefreshTimeoutSession(
      { provider: handle.provider, cwd: config?.cwd ?? process.cwd() },
      "finish",
    );
    this.opened.push(session);
    return session;
  }
}

class HungInterruptSession extends RefreshTimeoutSession {
  interruptCalled = false;
  readonly turnId: string;

  constructor(config: AgentSessionConfig, turnId: string) {
    super(config, "finish");
    this.turnId = turnId;
  }

  override async startTurn(): Promise<{ turnId: string }> {
    setTimeout(() => {
      this.push({ type: "turn_started", provider: this.provider, turnId: this.turnId });
    }, 0);
    return { turnId: this.turnId };
  }

  override async interrupt(): Promise<void> {
    this.interruptCalled = true;
    await new Promise(() => {});
  }
}

async function sendAfter(manager: AgentManager, agentId: string, text: string) {
  try {
    const dispatch = await startAgentRun(manager, agentId, text, logger);
    if (dispatch.disposition !== "turn_started") {
      return { sendError: "", disposition: dispatch.disposition };
    }
    await dispatch.started;
    let lifecycle = manager.getAgent(agentId)?.lifecycle ?? "";
    const idle = await vi
      .waitFor(
        () => {
          lifecycle = manager.getAgent(agentId)?.lifecycle ?? "";
          expect(lifecycle).toBe("idle");
        },
        { timeout: 2_000 },
      )
      .then(() => true)
      .catch(() => false);
    return {
      sendError: "",
      disposition: idle ? "turn_started:idle" : `turn_started:${lifecycle}`,
    };
  } catch (error) {
    return {
      sendError: error instanceof Error ? error.message : String(error),
      disposition: "",
    };
  }
}

async function harness(
  closeBehavior: "finish" | "hang" | "defer",
  initialProvider: "codex" | "claude" = "codex",
) {
  const workdir = createTempDirSync("agent-manager-refresh-2034-", { cleanup: "manual" });
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const cwd = join(workdir, "workspace");
  await mkdir(cwd);
  const client = new RefreshTimeoutClient(closeBehavior);
  const claude = new RefreshTimeoutClient("finish", "claude");
  const manager = new AgentManager({
    clients: { codex: client, claude },
    registry: storage,
    logger,
    rescueTimeouts: { reloadSessionCloseMs: 30, interruptSessionMs: 30 },
  });
  const created = await manager.createAgent({ provider: initialProvider, cwd }, undefined, {
    workspaceId: undefined,
  });
  return {
    cwd,
    storage,
    client,
    manager,
    agentId: created.id,
    first: () => client.opened[0]!,
    async cleanup() {
      await Promise.race([
        manager.closeAgent(created.id).catch(() => undefined),
        new Promise((resolve) => setTimeout(resolve, 200)),
      ]);
      await manager.flush().catch(() => undefined);
      await storage.flush().catch(() => undefined);
      await removeTempDir(workdir);
    },
  };
}

async function showBackground(
  manager: AgentManager,
  agentId: string,
  kind: "none" | "subagent" | "shell",
) {
  if (kind === "none") return;
  const session = manager.getAgent(agentId)?.session;
  if (!(session instanceof RefreshTimeoutSession)) {
    throw new Error("expected the refresh-timeout session");
  }
  const started: AgentStreamEvent =
    kind === "subagent"
      ? {
          type: "provider_subagent",
          provider: "codex",
          event: { type: "upsert", id: "child-1", title: "Child", status: "running" },
        }
      : {
          type: "background_work",
          provider: "codex",
          items: [{ id: "bash-1", kind: "shell", description: "npm test" }],
        };
  session.push(started);
  await vi.waitFor(async () => {
    const shells = manager.listAgentBackgroundWork(agentId).length;
    const subagents = (await manager.listProviderSubagents(agentId)).filter(
      (subagent) => subagent.status === "running",
    ).length;
    expect(shells + subagents).toBeGreaterThan(0);
  });
}

test("2034 refresh timeout: a close that finishes still accepts the next message", async () => {
  const h = await harness("finish");
  try {
    const reloaded = await h.manager.reloadAgentSession(h.agentId);
    expect(reloaded.id).toBe(h.agentId);
    expect(h.client.resumeSessionCalls).toBe(1);
    const sent = await sendAfter(h.manager, h.agentId, "after a finished refresh");
    expect(sent).toEqual({ sendError: "", disposition: "turn_started:idle" });
    expect(h.manager.getAgent(h.agentId)?.lifecycle).toBe("idle");
  } finally {
    await h.cleanup();
  }
});

test.each(["none", "subagent", "shell"] as const)(
  "2034 refresh timeout: hung close (%s) still accepts the next message",
  async (kind) => {
    const h = await harness("defer");
    try {
      await showBackground(h.manager, h.agentId, kind);
      await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
        "Timed out closing previous session during refresh",
      );
      const afterTimeout = h.manager.getAgent(h.agentId);
      expect({
        kind,
        lifecycleAfterTimeout: afterTimeout?.lifecycle,
        lastErrorAfterTimeout: afterTimeout?.lastError ?? "",
        resumeSessionCalls: h.client.resumeSessionCalls,
        sameSession: afterTimeout?.session === h.first(),
      }).toEqual({
        kind,
        lifecycleAfterTimeout: "error",
        lastErrorAfterTimeout: "Timed out closing previous session during refresh",
        resumeSessionCalls: 0,
        sameSession: true,
      });
      h.first().releaseClose();
      const afterRelease = h.manager.getAgent(h.agentId);
      expect(afterRelease?.lifecycle).toBe("error");
      expect(afterRelease?.lastError ?? "").toBe(
        "Timed out closing previous session during refresh",
      );
      expect(afterRelease?.session).toBe(h.first());
      expect(h.client.resumeSessionCalls).toBe(0);
      const sent = await sendAfter(h.manager, h.agentId, "after the refresh timeout");
      const afterSend = h.manager.getAgent(h.agentId);
      expect(sent).toEqual({ sendError: "", disposition: "turn_started:idle" });
      expect(h.client.resumeSessionCalls).toBe(1);
      expect(afterSend?.session === h.first()).toBe(false);
      expect(afterSend?.lifecycle).toBe("idle");
    } finally {
      await h.cleanup();
    }
  },
  20_000,
);

test("2034 refresh timeout: close resolves only when the next message resumes", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    const pending = sendAfter(h.manager, h.agentId, "while close is open");
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(h.client.resumeSessionCalls).toBe(0);
    expect(h.manager.getAgent(h.agentId)?.session).toBe(h.first());
    h.first().releaseClose();
    const sent = await pending;
    expect(sent).toEqual({ sendError: "", disposition: "turn_started:idle" });
    expect(h.client.resumeSessionCalls).toBe(1);
    expect(h.manager.getAgent(h.agentId)?.session === h.first()).toBe(false);
  } finally {
    await h.cleanup();
  }
});

test("2034 refresh timeout: close reject does not resume", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    h.first().rejectClose(new Error("close failed"));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const before = h.manager.getAgent(h.agentId);
    expect(before?.lifecycle).toBe("error");
    expect(before?.session).toBe(h.first());
    expect(h.client.resumeSessionCalls).toBe(0);
    const sent = await sendAfter(h.manager, h.agentId, "after close reject");
    expect(sent.sendError).toBe("Claude session is closed");
    expect(h.client.resumeSessionCalls).toBe(0);
    expect(h.manager.getAgent(h.agentId)?.session).toBe(h.first());
  } finally {
    await h.cleanup();
  }
});

test("2034 refresh timeout: a message and an out-of-band prompt resume once", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    h.client.holdResume();
    const pending = sendAfter(h.manager, h.agentId, "foreground after timeout");
    const outOfBand = h.manager.tryRunOutOfBand(h.agentId, "/handled");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(h.client.resumeSessionCalls).toBe(0);
    h.first().releaseClose();
    await vi.waitFor(() => {
      expect(h.client.resumeSessionCalls).toBe(1);
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(h.client.resumeSessionCalls).toBe(1);
    h.client.releaseResume();
    const [sent, handled] = await Promise.all([pending, outOfBand]);
    expect(sent).toEqual({ sendError: "", disposition: "turn_started:idle" });
    expect(handled).toBe(true);
    expect(h.client.resumeSessionCalls).toBe(1);
    expect(h.manager.getAgent(h.agentId)?.session === h.first()).toBe(false);
  } finally {
    await h.cleanup();
  }
});

function within<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), 2_000);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

test("2034 refresh timeout: metadata settles while a message waits for close", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    const pending = h.manager.tryRunOutOfBand(h.agentId, "/handled");
    // Let the probe reach the wait on the timed-out close before queuing metadata.
    await Promise.resolve();
    await expect(
      within(
        h.manager.setMetadata(h.agentId, { note: "saved" }),
        "metadata blocked by pending close",
      ),
    ).resolves.toEqual({ note: "saved" });
    expect(h.client.resumeSessionCalls).toBe(0);
    expect(h.first().outOfBandHandled).toBe(false);
    h.first().releaseClose();
    await expect(pending).resolves.toBe(true);
    await vi.waitFor(() => expect(h.client.opened[1]?.outOfBandHandled).toBe(true));
    expect(h.manager.getAgent(h.agentId)?.metadata).toEqual({ note: "saved" });
    expect(h.first().outOfBandHandled).toBe(false);
  } finally {
    h.first().releaseClose();
    await h.cleanup();
  }
});

test("2034 refresh timeout: an empty switch segment retries after close settles", async () => {
  const h = await harness("defer", "claude");
  try {
    // Switching is its own operation: the marker commits an empty segment and no prompt runs yet.
    const switched = await h.manager.switchAgentProvider(h.agentId, { toProvider: "codex" });
    expect(switched.session).toBe(h.first());
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    h.first().releaseClose();
    // The first prompt of the empty segment asks for a switch to the provider it is already on.
    const retry = await within(
      switchProviderAndSend({
        agentManager: h.manager,
        agentStorage: h.storage,
        agentId: h.agentId,
        logger,
        providerSwitch: { provider: "codex" },
        prompt: "first prompt after refresh",
        messageId: randomUUID(),
        idleOnly: true,
      }),
      "committed switch retry blocked behind its own lifecycle mutation",
    );
    if (retry.disposition !== "turn_started") throw new Error("expected a foreground turn");
    await retry.started;
    expect(h.client.resumeSessionCalls).toBe(1);
    expect(h.manager.getAgent(h.agentId)?.session).toBe(h.client.opened[1]);
    await vi.waitFor(() => expect(h.manager.getAgent(h.agentId)?.lifecycle).toBe("idle"));
  } finally {
    h.client.opened[0]?.releaseClose();
    await h.cleanup();
  }
});

test("2034 refresh timeout: Stop during a blocked resume settles the waiting foreground run", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    h.client.holdResume();
    const stream = h.manager.streamAgent(h.agentId, "stop while resuming");
    const firstEvent = stream.next();
    h.first().releaseClose();
    // The recovery is inside the held provider resume: no timing guess is involved.
    await h.client.enteredResume;
    expect(h.client.resumeSessionCalls).toBe(1);
    expect(
      h.manager.hasInFlightRun(h.agentId),
      "a pending prompt is not reported in flight while its resume is blocked",
    ).toBe(true);
    const duringResume = h.manager.getAgent(h.agentId);
    expect(duringResume, "the recovery dropped the agent row it is replacing").not.toBeNull();
    expect(duringResume?.session).toBe(h.first());
    await expect(h.manager.cancelAgentRun(h.agentId)).resolves.toEqual({ status: "settled" });
    expect(h.manager.hasInFlightRun(h.agentId), "Stop left the waiting prompt in flight").toBe(
      false,
    );
    h.client.releaseResume();
    await expect(
      within(firstEvent, "the stopped prompt did not settle once the resume finished"),
    ).resolves.toMatchObject({ value: { type: "turn_canceled" } });
    await stream.return(undefined);
    const afterResume = h.manager.getAgent(h.agentId);
    expect(afterResume?.session).toBe(h.client.opened[1]);
    expect(afterResume?.lifecycle).toBe("idle");
    const retry = await sendAfter(h.manager, h.agentId, "after Stop during resume");
    expect(retry).toEqual({ sendError: "", disposition: "turn_started:idle" });
    expect(h.client.resumeSessionCalls).toBe(1);
  } finally {
    h.client.releaseResume();
    h.first().releaseClose();
    await h.cleanup();
  }
}, 20_000);

test("2034 refresh timeout: a foreground recovery failure can be retried", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    const stream = h.manager.streamAgent(h.agentId, "while the workspace disappears");
    const failed = stream.next().catch((error: unknown) => error);
    await removeTempDir(h.cwd);
    h.first().releaseClose();
    expect(await failed).toMatchObject({
      message: expect.stringContaining("Working directory does not exist:"),
    });
    expect(h.client.resumeSessionCalls).toBe(0);
    expect(h.manager.getAgent(h.agentId)?.session).toBe(h.first());
    await mkdir(h.cwd);
    expect(h.manager.hasInFlightRun(h.agentId), "failed recovery leaked its foreground run").toBe(
      false,
    );
    const retry = h.manager.streamAgent(h.agentId, "after the workspace returns");
    try {
      await expect(retry.next()).resolves.toMatchObject({ value: { type: "turn_started" } });
      await expect(retry.next()).resolves.toMatchObject({ value: { type: "turn_completed" } });
      expect(h.client.resumeSessionCalls).toBe(1);
    } finally {
      await retry.return(undefined);
    }
  } finally {
    h.first().releaseClose();
    await h.cleanup();
  }
});

test("2034 refresh timeout: an archived session cannot accept a waiting command", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    const oldClose = vi.spyOn(h.first(), "close");
    const oldHandler = vi.spyOn(h.first(), "tryHandleOutOfBand");
    const archived = h.manager.archiveAgent(h.agentId);
    await vi.waitFor(() => expect(oldClose).toHaveBeenCalledOnce());
    const accept = vi.fn();
    const pending = h.manager.tryRunOutOfBand(h.agentId, "/handled", undefined, accept);
    // The probe captures the live row; archive is already in the lifecycle lane.
    await Promise.resolve();
    h.first().releaseClose();
    await archived;
    expect(h.manager.getAgent(h.agentId)).toBeNull();
    await expect(pending, "a waiting command was accepted after archive").resolves.toBe(false);
    expect(accept).not.toHaveBeenCalled();
    expect(oldHandler).not.toHaveBeenCalled();
    expect(h.client.resumeSessionCalls).toBe(0);
  } finally {
    h.first().releaseClose();
    await h.cleanup();
  }
});

function closeLatch() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

test("2034 refresh timeout: a session being archived rejects commands both awaiting and arriving after a failed refresh close", async () => {
  const h = await harness("defer");
  const oldSession = h.first();
  const archiveEntered = closeLatch();
  const archiveClose = closeLatch();
  let archived: ReturnType<AgentManager["archiveAgent"]> | undefined;
  let foreground: ReturnType<AgentManager["streamAgent"]> | undefined;
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    vi.spyOn(oldSession, "close").mockImplementationOnce(() => {
      archiveEntered.release();
      return archiveClose.promise;
    });
    const oldHandler = vi.spyOn(oldSession, "tryHandleOutOfBand");
    archived = h.manager.archiveAgent(h.agentId);
    await within(archiveEntered.promise, "archive did not reach its own close");
    expect((await h.storage.get(h.agentId))?.archivedAt).toEqual(expect.any(String));
    expect(h.manager.getAgent(h.agentId)?.session).toBe(oldSession);

    const onAccepted = vi.fn();
    const pending = h.manager.tryRunOutOfBand(h.agentId, "/handled", undefined, onAccepted);
    // The live lookup has already run. Its continuation precedes the close rejection.
    oldSession.rejectClose(new Error("refresh close rejected after timeout"));
    await expect(within(pending, "command waited behind the unfinished archive")).resolves.toBe(
      false,
    );
    expect(onAccepted).not.toHaveBeenCalled();
    expect(oldHandler).not.toHaveBeenCalled();
    expect(oldSession.outOfBandHandled).toBe(false);
    expect(h.client.resumeSessionCalls).toBe(0);

    const onLateAccepted = vi.fn();
    const late = h.manager.tryRunOutOfBand(h.agentId, "/handled", undefined, onLateAccepted);
    await expect(
      within(late, "late command waited behind the unfinished archive"),
      "late command was accepted after the refresh close rejected",
    ).resolves.toBe(false);
    expect(onLateAccepted).not.toHaveBeenCalled();
    expect(oldHandler).not.toHaveBeenCalled();
    expect(oldSession.outOfBandHandled).toBe(false);
    expect(h.client.resumeSessionCalls).toBe(0);

    const startTurn = vi.spyOn(oldSession, "startTurn");
    foreground = h.manager.streamAgent(h.agentId, "late foreground prompt");
    await expect(
      within(foreground.next(), "foreground prompt waited for archive"),
    ).resolves.toMatchObject({ value: { type: "turn_canceled" } });
    expect(startTurn).not.toHaveBeenCalled();
    expect(h.manager.hasInFlightRun(h.agentId)).toBe(false);
    expect(h.client.resumeSessionCalls).toBe(0);

    archiveClose.release();
    await archived;
    expect(h.manager.getAgent(h.agentId)).toBeNull();
  } finally {
    archiveClose.release();
    oldSession.releaseClose();
    await archived?.catch(() => undefined);
    await foreground?.return(undefined);
    await h.cleanup();
  }
});

test("2034 refresh timeout: a failed out-of-band recovery does not poison the next probe", async () => {
  const h = await harness("defer");
  try {
    await expect(h.manager.reloadAgentSession(h.agentId)).rejects.toThrow(
      "Timed out closing previous session during refresh",
    );
    await removeTempDir(h.cwd);
    const pending = h.manager.tryRunOutOfBand(h.agentId, "/handled");
    h.first().releaseClose();
    await expect(pending).rejects.toThrow("Working directory does not exist:");
    expect(h.client.resumeSessionCalls).toBe(0);
    expect(h.manager.getAgent(h.agentId)?.session).toBe(h.first());
    expect(h.manager.hasInFlightRun(h.agentId)).toBe(false);

    await mkdir(h.cwd);
    await expect(h.manager.tryRunOutOfBand(h.agentId, "/handled")).resolves.toBe(true);
    expect(h.client.resumeSessionCalls).toBe(1);
    await vi.waitFor(() => expect(h.client.opened[1]?.outOfBandHandled).toBe(true));
  } finally {
    h.first().releaseClose();
    await h.cleanup();
  }
});

// This would reverse the behavior covered in agent-manager.test.ts; leave it unchanged here.
test.skip("2034 stop: a hung interrupt does not leave the agent running", async () => {
  const workdir = createTempDirSync("agent-manager-stop-2034-", { cleanup: "manual" });
  const storage = new AgentStorage(join(workdir, "agents"), logger);
  const session = new HungInterruptSession({ provider: "codex", cwd: workdir }, "stop-hang-2034");
  const client: AgentClient = {
    provider: "codex",
    capabilities: CAPABILITIES,
    async isAvailable() {
      return true;
    },
    async fetchCatalog() {
      return { models: [], modes: [] };
    },
    async createSession() {
      return session;
    },
    async resumeSession() {
      return new RefreshTimeoutSession({ provider: "codex", cwd: workdir }, "finish");
    },
  };
  const manager = new AgentManager({
    clients: { codex: client },
    registry: storage,
    logger,
    rescueTimeouts: { interruptSessionMs: 30, reloadSessionCloseMs: 30 },
    idFactory: () => "00000000-0000-4000-8000-000000002034",
  });
  try {
    const created = await manager.createAgent({ provider: "codex", cwd: workdir }, undefined, {
      workspaceId: undefined,
    });
    const run = manager.streamAgent(created.id, "exercise stop" as AgentPromptInput);
    void (async () => {
      for await (const _event of run) {
        // Keep the foreground stream subscribed.
      }
    })();
    await manager.waitForAgentRunStart(created.id);
    const stopped = await manager.cancelAgentRun(created.id);
    await new Promise((resolve) => setTimeout(resolve, 400));
    const sent = await sendAfter(manager, created.id, "after stop");
    expect({
      stopStatus: stopped.status,
      interruptCalled: session.interruptCalled,
      lifecycleAfterWait: manager.getAgent(created.id)?.lifecycle,
      activeTurn: manager.getAgent(created.id)?.activeForegroundTurnId ?? null,
      sendError: sent.sendError,
      disposition: sent.disposition,
    }).toEqual({
      stopStatus: "settled",
      interruptCalled: true,
      lifecycleAfterWait: "idle",
      activeTurn: null,
      sendError: "",
      disposition: "turn_started:idle",
    });
  } finally {
    await Promise.race([
      manager.closeAgent("00000000-0000-4000-8000-000000002034").catch(() => undefined),
      new Promise((resolve) => setTimeout(resolve, 200)),
    ]);
    await manager.flush().catch(() => undefined);
    await storage.flush().catch(() => undefined);
    await removeTempDir(workdir);
  }
}, 20_000);
