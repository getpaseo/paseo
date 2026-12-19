import type pino from "pino";
import type { AgentProfile } from "@getpaseo/protocol/messages";
import type { SessionInboundMessage, SessionOutboundMessage } from "../../messages.js";
import type { DaemonConfigStore } from "../../daemon-config-store.js";
import type { AgentStorage } from "../../agent/agent-storage.js";
import type { ProjectRegistry } from "../../workspace-registry.js";
import type { BotRevisionStore } from "../../agent/bot-revisions.js";
import type { BotMemoryStore } from "../../agent/bot-memory.js";
import type { BotTriggerService } from "../../agent/bot-triggers.js";
import type { CreateAgentCommandResult } from "../../agent/create-agent/create.js";
import { BUILTIN_BOT_BUILDER_ID, type BotTriggerInput } from "@getpaseo/protocol/messages";
import {
  resolveBundledSkillsDir,
  stripMemoryStamp,
  buildBotContextPreview,
} from "../../agent/bot-runtime.js";
import { discoverLocalSkills } from "../../agent/bot-skills.js";

export interface BotSessionHost {
  emit(msg: SessionOutboundMessage): void;
}

export interface BotSessionOperations {
  /** Launches an agent for a Bot handoff in the requested workspace mode. */
  createHandoffAgent(input: {
    sourceAgentId: string;
    targetBot: AgentProfile;
    mode: "same_workspace" | "new_workspace";
    prompt: string;
  }): Promise<CreateAgentCommandResult & { workspaceId: string | null }>;
  /** Recent activity of an agent, used as the handoff context fallback. */
  describeAgentActivity(agentId: string): Promise<string>;
}

export interface BotSessionOptions {
  host: BotSessionHost;
  daemonConfigStore: DaemonConfigStore;
  agentStorage: AgentStorage;
  projectRegistry: ProjectRegistry;
  botRevisions?: BotRevisionStore;
  botMemory?: BotMemoryStore;
  botTriggers?: BotTriggerService;
  operations: BotSessionOperations;
  /** Injectable so tests can point discovery at a temp home instead of the real one. */
  discoverSkills?: typeof discoverLocalSkills;
  logger: pino.Logger;
}

function findBot(botId: string, profiles: readonly AgentProfile[]): AgentProfile | undefined {
  return profiles.find((profile) => profile.id === botId);
}

/** Locked Bots (the Bot Builder and any locked entry) never accept revisions or SOP edits. */
function rejectLockedBot(bot: AgentProfile | undefined, botId: string): AgentProfile {
  if (!bot) throw new Error(`No Bot has id '${botId}'`);
  if (bot.locked === true || bot.id === BUILTIN_BOT_BUILDER_ID) {
    throw new Error(`Bot '${botId}' is locked and cannot be modified`);
  }
  return bot;
}

/**
 * The `bot.*` RPC surface. Every handler answers with its correlated response, carrying the
 * operation error in `error` rather than an `rpc_error` so a client can show it in place.
 */
export class BotSession {
  private readonly host: BotSessionHost;
  private readonly daemonConfigStore: DaemonConfigStore;
  private readonly agentStorage: AgentStorage;
  private readonly projectRegistry: ProjectRegistry;
  private readonly botRevisions?: BotRevisionStore;
  private readonly botMemory?: BotMemoryStore;
  private readonly botTriggers?: BotTriggerService;
  private readonly operations: BotSessionOperations;
  private readonly discoverSkills: typeof discoverLocalSkills;
  private readonly logger: pino.Logger;

  constructor(options: BotSessionOptions) {
    this.host = options.host;
    this.daemonConfigStore = options.daemonConfigStore;
    this.agentStorage = options.agentStorage;
    this.projectRegistry = options.projectRegistry;
    this.botRevisions = options.botRevisions;
    this.botMemory = options.botMemory;
    this.botTriggers = options.botTriggers;
    this.operations = options.operations;
    this.discoverSkills = options.discoverSkills ?? discoverLocalSkills;
    this.logger = options.logger.child({ module: "bot-session" });
  }

  dispatch(msg: SessionInboundMessage): Promise<void> | undefined {
    switch (msg.type) {
      case "bot.revisions.list.request":
        return this.handleRevisionsList(msg);
      case "bot.revisions.rollback.request":
        return this.handleRevisionsRollback(msg);
      case "bot.context.preview.request":
        return this.handleContextPreview(msg);
      case "bot.skills.discover.request":
        return this.handleSkillsDiscover(msg);
      case "bot.memory.get.request":
        return this.handleMemoryGet(msg);
      case "bot.memory.set.request":
        return this.handleMemorySet(msg);
      case "bot.sop.apply.request":
        return this.handleSopApply(msg);
      case "bot.handoff.request":
        return this.handleHandoff(msg);
      case "bot.triggers.list.request":
        return this.handleTriggersList(msg);
      case "bot.triggers.upsert.request":
        return this.handleTriggersUpsert(msg);
      case "bot.triggers.delete.request":
        return this.handleTriggersDelete(msg);
      default:
        return undefined;
    }
  }

  private savedBots(): AgentProfile[] {
    return this.daemonConfigStore.get().agentProfiles ?? [];
  }

  private async handleRevisionsList(
    msg: Extract<SessionInboundMessage, { type: "bot.revisions.list.request" }>,
  ): Promise<void> {
    const { requestId, botId } = msg;
    try {
      if (!this.botRevisions) throw new Error("Bot revisions are not available on this daemon");
      const revisions = await this.botRevisions.list(botId);
      this.host.emit({
        type: "bot.revisions.list.response",
        payload: { botId, revisions, error: null, requestId },
      });
    } catch (error) {
      this.logger.error({ err: error, botId }, "bot.revisions.list failed");
      this.host.emit({
        type: "bot.revisions.list.response",
        payload: { botId, revisions: [], error: describeError(error), requestId },
      });
    }
  }

  private async handleRevisionsRollback(
    msg: Extract<SessionInboundMessage, { type: "bot.revisions.rollback.request" }>,
  ): Promise<void> {
    const { requestId, botId, revisionId } = msg;
    try {
      if (!this.botRevisions) throw new Error("Bot revisions are not available on this daemon");
      const bot = rejectLockedBot(findBot(botId, this.savedBots()), botId);
      const revision = await this.botRevisions.get(botId, revisionId);
      if (!revision) throw new Error(`No revision has id '${revisionId}' for Bot '${botId}'`);
      // The rollback snapshots the pre-rollback state first, so rolling back a rollback works.
      await this.botRevisions.record(bot, "rollback", {
        summary: `Rollback to revision ${revision.revisionId}`,
      });
      await this.daemonConfigStore.patch((current) => {
        const next: AgentProfile[] = [];
        for (const profile of current.agentProfiles ?? []) {
          next.push(profile.id === botId ? { ...revision.snapshot, id: botId } : profile);
        }
        return { agentProfiles: next };
      });
      const rolledBack =
        findBot(botId, this.savedBots()) ?? ({ ...revision.snapshot, id: botId } as AgentProfile);
      this.host.emit({
        type: "bot.revisions.rollback.response",
        payload: { botId, bot: rolledBack, error: null, requestId },
      });
    } catch (error) {
      this.logger.error({ err: error, botId }, "bot.revisions.rollback failed");
      this.host.emit({
        type: "bot.revisions.rollback.response",
        payload: { botId, bot: null, error: describeError(error), requestId },
      });
    }
  }

  private async handleContextPreview(
    msg: Extract<SessionInboundMessage, { type: "bot.context.preview.request" }>,
  ): Promise<void> {
    const { requestId, botId, projectId, profileOverride } = msg;
    try {
      const profile = profileOverride ?? findBot(botId, this.savedBots());
      if (!profile) throw new Error(`No Bot has id '${botId}'`);
      const skillsDir = await resolveBundledSkillsDir();
      const memory = this.botMemory
        ? await this.botMemory.read(botId, projectId)
        : { content: "", updatedAt: null };
      const preview = buildBotContextPreview({
        profile,
        skillsDir,
        projectMemory: stripMemoryStamp(memory.content),
        delegated: false,
      });
      this.host.emit({
        type: "bot.context.preview.response",
        payload: {
          botId,
          systemPromptPreview: preview.systemPromptPreview,
          skillsPromptPreview: preview.skillsPromptPreview,
          projectMemoryPreview: preview.projectMemoryPreview,
          delegationPromptPreview: preview.delegationPromptPreview,
          enabledTools: preview.enabledTools,
          disabledTools: preview.disabledTools,
          localSkills: preview.localSkills,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.logger.error({ err: error, botId }, "bot.context.preview failed");
      this.host.emit({
        type: "bot.context.preview.response",
        payload: {
          botId,
          systemPromptPreview: "",
          skillsPromptPreview: "",
          projectMemoryPreview: "",
          delegationPromptPreview: "",
          enabledTools: [],
          disabledTools: [],
          localSkills: [],
          error: describeError(error),
          requestId,
        },
      });
    }
  }

  private async handleSkillsDiscover(
    msg: Extract<SessionInboundMessage, { type: "bot.skills.discover.request" }>,
  ): Promise<void> {
    const { requestId, projectPath } = msg;
    try {
      const skills = await this.discoverSkills(projectPath?.trim() ? { projectPath } : undefined);
      this.host.emit({
        type: "bot.skills.discover.response",
        payload: { skills, error: null, requestId },
      });
    } catch (error) {
      this.logger.error({ err: error }, "bot.skills.discover failed");
      this.host.emit({
        type: "bot.skills.discover.response",
        payload: { skills: [], error: describeError(error), requestId },
      });
    }
  }

  private async handleMemoryGet(
    msg: Extract<SessionInboundMessage, { type: "bot.memory.get.request" }>,
  ): Promise<void> {
    const { requestId, botId, projectId } = msg;
    try {
      if (!this.botMemory) throw new Error("Bot memory is not available on this daemon");
      const record = await this.botMemory.read(botId, projectId);
      this.host.emit({
        type: "bot.memory.get.response",
        payload: {
          botId,
          projectId: projectId ?? null,
          content: stripMemoryStamp(record.content),
          updatedAt: record.updatedAt,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.logger.error({ err: error, botId }, "bot.memory.get failed");
      this.host.emit({
        type: "bot.memory.get.response",
        payload: {
          botId,
          projectId: projectId ?? null,
          content: "",
          updatedAt: null,
          error: describeError(error),
          requestId,
        },
      });
    }
  }

  private async handleMemorySet(
    msg: Extract<SessionInboundMessage, { type: "bot.memory.set.request" }>,
  ): Promise<void> {
    const { requestId, botId, projectId, content } = msg;
    try {
      if (!this.botMemory) throw new Error("Bot memory is not available on this daemon");
      const updatedAt = await this.botMemory.write(botId, projectId, content);
      this.host.emit({
        type: "bot.memory.set.response",
        payload: {
          botId,
          projectId: projectId ?? null,
          ok: true,
          updatedAt: updatedAt.toISOString(),
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.logger.error({ err: error, botId }, "bot.memory.set failed");
      this.host.emit({
        type: "bot.memory.set.response",
        payload: {
          botId,
          projectId: projectId ?? null,
          ok: false,
          updatedAt: null,
          error: describeError(error),
          requestId,
        },
      });
    }
  }

  private async handleSopApply(
    msg: Extract<SessionInboundMessage, { type: "bot.sop.apply.request" }>,
  ): Promise<void> {
    const { requestId, botId, skillInstructions, placeholder, notes, summary } = msg;
    try {
      if (!this.botRevisions) throw new Error("Bot revisions are not available on this daemon");
      const bot = rejectLockedBot(findBot(botId, this.savedBots()), botId);
      const patch: Partial<Pick<AgentProfile, "skillInstructions" | "placeholder" | "notes">> = {};
      if (skillInstructions !== undefined) patch.skillInstructions = skillInstructions;
      if (placeholder !== undefined) patch.placeholder = placeholder;
      if (notes !== undefined) patch.notes = notes;
      if (Object.keys(patch).length === 0) {
        throw new Error("Apply at least one of skillInstructions, placeholder, or notes");
      }
      // The SOP change snapshots the current profile first, so it can be rolled back.
      await this.botRevisions.record(bot, "sop_proposal", { summary });
      await this.daemonConfigStore.patch((current) => {
        const next: AgentProfile[] = [];
        for (const profile of current.agentProfiles ?? []) {
          next.push(profile.id === botId ? { ...profile, ...patch } : profile);
        }
        return { agentProfiles: next };
      });
      const updated = findBot(botId, this.savedBots());
      this.host.emit({
        type: "bot.sop.apply.response",
        payload: { botId, bot: updated ?? null, error: null, requestId },
      });
    } catch (error) {
      this.logger.error({ err: error, botId }, "bot.sop.apply failed");
      this.host.emit({
        type: "bot.sop.apply.response",
        payload: { botId, bot: null, error: describeError(error), requestId },
      });
    }
  }

  private async handleHandoff(
    msg: Extract<SessionInboundMessage, { type: "bot.handoff.request" }>,
  ): Promise<void> {
    const { requestId, sourceAgentId, targetBotId, mode, summary, prompt, artifactPaths } = msg;
    try {
      const targetBot = findBot(targetBotId, this.savedBots());
      if (!targetBot) throw new Error(`No Bot has id '${targetBotId}'`);
      const record = await this.agentStorage.get(sourceAgentId);
      if (!record) throw new Error(`Agent ${sourceAgentId} no longer exists`);
      const handoffPrompt = await this.buildHandoffPrompt({
        sourceAgentId,
        targetBot,
        summary,
        prompt,
        artifactPaths,
      });
      const created = await this.operations.createHandoffAgent({
        sourceAgentId,
        targetBot,
        mode,
        prompt: handoffPrompt,
      });
      this.host.emit({
        type: "bot.handoff.response",
        payload: {
          agentId: created.snapshot.id,
          workspaceId: created.workspaceId,
          error: null,
          requestId,
        },
      });
    } catch (error) {
      this.logger.error({ err: error, sourceAgentId, targetBotId }, "bot.handoff failed");
      this.host.emit({
        type: "bot.handoff.response",
        payload: { agentId: null, workspaceId: null, error: describeError(error), requestId },
      });
    }
  }

  private async buildHandoffPrompt(input: {
    sourceAgentId: string;
    targetBot: AgentProfile;
    summary: string | undefined;
    prompt: string | undefined;
    artifactPaths: string[] | undefined;
  }): Promise<string> {
    const sections: string[] = [
      `You are taking over work handed off to the ${input.targetBot.name} Bot.`,
    ];
    if (input.summary?.trim()) {
      sections.push(`Summary from the previous agent:\n${input.summary.trim()}`);
    }
    if (input.prompt?.trim()) {
      sections.push(`The task:\n${input.prompt.trim()}`);
    }
    if (input.artifactPaths && input.artifactPaths.length > 0) {
      sections.push(
        `Artifacts from the previous work:\n${input.artifactPaths.map((path) => `- ${path}`).join("\n")}`,
      );
    }
    const explicit = input.summary?.trim() || input.prompt?.trim();
    if (!explicit) {
      const activity = await this.operations
        .describeAgentActivity(input.sourceAgentId)
        .catch(() => "");
      if (activity.trim()) {
        sections.push(`Recent activity of the previous agent:\n${activity.trim()}`);
      }
    }
    return sections.join("\n\n");
  }

  private async handleTriggersList(
    msg: Extract<SessionInboundMessage, { type: "bot.triggers.list.request" }>,
  ): Promise<void> {
    const { requestId, botId } = msg;
    try {
      if (!this.botTriggers) throw new Error("Bot triggers are not available on this daemon");
      const triggers = await this.botTriggers.list(botId);
      this.host.emit({
        type: "bot.triggers.list.response",
        payload: { triggers, error: null, requestId },
      });
    } catch (error) {
      this.logger.error({ err: error }, "bot.triggers.list failed");
      this.host.emit({
        type: "bot.triggers.list.response",
        payload: { triggers: [], error: describeError(error), requestId },
      });
    }
  }

  private async handleTriggersUpsert(
    msg: Extract<SessionInboundMessage, { type: "bot.triggers.upsert.request" }>,
  ): Promise<void> {
    const { requestId, trigger } = msg;
    try {
      if (!this.botTriggers) throw new Error("Bot triggers are not available on this daemon");
      const saved = await this.upsertTrigger(trigger);
      this.host.emit({
        type: "bot.triggers.upsert.response",
        payload: { trigger: saved, error: null, requestId },
      });
    } catch (error) {
      this.logger.error({ err: error, triggerId: trigger.id }, "bot.triggers.upsert failed");
      this.host.emit({
        type: "bot.triggers.upsert.response",
        payload: { trigger: null, error: describeError(error), requestId },
      });
    }
  }

  /** Validates the trigger against the Bot and project before the service persists it. */
  private async upsertTrigger(trigger: BotTriggerInput) {
    if (!this.botTriggers) throw new Error("Bot triggers are not available on this daemon");
    const bot = findBot(trigger.botId, this.savedBots());
    if (!bot) throw new Error(`No Bot has id '${trigger.botId}'`);
    if (trigger.projectId) {
      const project = await this.projectRegistry.get(trigger.projectId).catch(() => null);
      if (!project) throw new Error(`No project has id '${trigger.projectId}'`);
    }
    return this.botTriggers.upsert(trigger);
  }

  private async handleTriggersDelete(
    msg: Extract<SessionInboundMessage, { type: "bot.triggers.delete.request" }>,
  ): Promise<void> {
    const { requestId, triggerId } = msg;
    try {
      if (!this.botTriggers) throw new Error("Bot triggers are not available on this daemon");
      const deleted = await this.botTriggers.delete(triggerId);
      this.host.emit({
        type: "bot.triggers.delete.response",
        payload: { triggerId, deleted, error: null, requestId },
      });
    } catch (error) {
      this.logger.error({ err: error, triggerId }, "bot.triggers.delete failed");
      this.host.emit({
        type: "bot.triggers.delete.response",
        payload: { triggerId, deleted: false, error: describeError(error), requestId },
      });
    }
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
