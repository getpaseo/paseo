import { createHash, createHmac, randomBytes } from "node:crypto";
import path from "node:path";
import { createHostTransportFactory, parseHostTarget } from "@getpaseo/client/node";
import type {
  HostInstructionsCommand,
  HostInstructionsResponseSchema,
} from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import { z } from "zod";
import type { AgentMessageDelivery } from "../agent/agent-messages/index.js";
import { AgentManagerShuttingDownError, type AgentManager } from "../agent/agent-manager.js";
import {
  AgentTurnBusyError,
  sendPreparedPromptToAgent,
  waitForAgentRunStartWithTimeout,
} from "../agent/agent-prompt.js";
import { fingerprintRequest, type MessageReceipts } from "../message-receipts/index.js";
import type { AgentStorage } from "../agent/agent-storage.js";
import { createConnectionOfferV2, encodeOfferToFragmentUrl } from "../connection-offer.js";
import { loadOrCreateDaemonKeyPair } from "../daemon-keypair.js";
import { isStoredAgentProviderAvailable } from "../persistence-hooks.js";
import {
  createRelayRuntime,
  type RelayRuntime,
  type RelayRuntimeConfig,
} from "../relay-runtime.js";
import type { WorkspaceRegistry } from "../workspace-registry.js";
import { admitSecuredRelaySocket } from "../websocket/secure-relay-ingress.js";
import {
  projectActivityRow,
  sharesWorkspace,
  ActivitySummaryGrants,
  paginateSummary,
  SummaryPage,
  SummaryRequest,
  summaryWindow,
} from "./activity-summary.js";
import { HostInstructionInbox, HostInstructionSchema, type InboxRequest } from "./inbox.js";
import {
  HostInstructionOutbox,
  HostInstructionReceiptSchema,
  type HostReplyBehavior,
} from "./outbox.js";
import { HostInstructionConversationTarget as ConversationTarget } from "./tool-output-schemas.js";
import {
  InstructionFileWriter,
  InstructionPersistenceError,
  readInstructionFile,
} from "./storage.js";

const Registration = z.object({
  destinationId: z.string(),
  offer: z.string(),
  token: z.string(),
  agentId: z.string().optional(),
  activitySummary: z.literal(true).optional(),
  summaryPolicy: z.literal(true).optional(),
  pendingSummary: z.literal(true).optional(),
  workspaceId: z.string().optional(),
});
type Registration = z.infer<typeof Registration>;
type ManagementResult = Omit<
  z.infer<typeof HostInstructionsResponseSchema>["payload"],
  "requestId"
>;

const ListRequest = z.object({
  action: z.literal("list"),
  afterAgentId: z.string().min(1).max(256).optional(),
  agentId: z.string().min(1).max(256).optional(),
});
type ListRequest = z.infer<typeof ListRequest>;
interface TargetPage {
  targets: ConversationTarget[];
  nextCursor?: string;
}
const SummaryDirectory = z.object({
  action: z.literal("summary_directory"),
  receiverId: z.string().min(1).max(256),
  after: z.string().min(1).max(256).optional(),
});
type SummaryDirectory = z.infer<typeof SummaryDirectory>;
const SummaryStatus = z.object({
  action: z.literal("summary_status"),
  receiverId: z.string().min(1).max(256),
  workspaceId: z.string().min(1).max(256).optional(),
});
type SummaryStatus = z.infer<typeof SummaryStatus>;
const Request = z.discriminatedUnion("action", [
  ListRequest,
  SummaryDirectory,
  SummaryStatus,
  SummaryRequest,
  z.object({ action: z.literal("submit"), instruction: HostInstructionSchema }),
  z.object({ action: z.literal("cancel"), instruction: HostInstructionSchema }),
  z.object({ action: z.literal("status"), id: z.uuid(), expiresAt: z.number().int().positive() }),
]);
type Request = z.infer<typeof Request>;

const Frame = z.object({ token: z.string().max(128), request: Request });
const Reply = z.discriminatedUnion("ok", [
  z.object({
    ok: z.literal(true),
    receipt: HostInstructionReceiptSchema.nullable(),
    targets: z.array(ConversationTarget).optional(),
    activity: SummaryPage.optional(),
    workspaceIds: z.array(z.string().min(1).max(256)).max(100).optional(),
    nextCursor: z.string().min(1).max(256).optional(),
  }),
  z.object({ ok: z.literal(false), state: z.enum(["failed", "revoked", "denied"]) }),
]);

function instructionRelayIdentityFile(paseoHome: string): string {
  return path.join(paseoHome, "host-instructions", "relay-id.json");
}

function registrationKey(registration: Registration): string {
  return registration.token.slice(0, 36);
}

// The outbox persists this key before delivery. Relay addresses and credentials
// can change while the receiving daemon's protected identity stays the same.
function deliveryKey(registration: Registration): string {
  const target = parseHostTarget(registration.offer);
  if (target.kind !== "socket" || target.offer?.minimumSecurityMode !== "protected") {
    throw new Error("Host instructions require a protected relay offer");
  }
  const identity = createHash("sha256")
    .update(
      JSON.stringify([
        registration.destinationId,
        target.offer.serverId,
        target.offer.daemonPublicKeyB64,
        registration.agentId,
      ]),
    )
    .digest("base64url");
  return `${registrationKey(registration)}:${identity}`;
}

interface RuntimeOptions {
  paseoHome: string;
  serverId: string;
  logger: Logger;
  agentManager: AgentManager;
  agentStorage: AgentStorage;
  workspaceRegistry: WorkspaceRegistry;
  relay: () => RelayRuntimeConfig;
}

interface ActiveInstruction {
  sourceId: string;
  id: string;
  admitted: boolean;
  claim?: Promise<InboxRequest | null>;
  releaseQueueOnShutdown?: () => void;
}

export class HostInstructionsRuntime {
  private relay: RelayRuntime | undefined;
  private relayReady: Promise<string> | undefined;
  private credentialKey: Promise<string> | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribeStop: (() => void) | undefined;
  private unsubscribeTurns: (() => void) | undefined;
  private readonly active = new Map<string, ActiveInstruction>();
  private readonly discoveredTargets = new Map<string, TargetPage>();
  private busy = false;
  private stopped = false;
  private closing: Promise<void> | undefined;

  private constructor(
    private readonly options: RuntimeOptions,
    private readonly inbox: HostInstructionInbox,
    private readonly summaryGrants: ActivitySummaryGrants,
    private readonly registrations: Map<string, Registration>,
    private readonly registrationWriter: InstructionFileWriter,
    readonly outbox: HostInstructionOutbox,
    private relayId: string | null,
  ) {}

  start(
    agentMessages: Pick<AgentMessageDelivery, "sendDirect" | "enqueue">,
    receipts: MessageReceipts,
  ): void {
    if (this.stopped || this.timer) return;
    const { agentManager } = this.options;
    this.unsubscribeStop = agentManager.onStop((agentId) => {
      const active = this.active.get(agentId);
      this.setStopHold(agentId, true, active?.admitted === false ? active : undefined);
    });
    this.unsubscribeTurns = agentManager.onPromptAdmission((agentId) =>
      this.setStopHold(agentId, false),
    );
    this.timer = setInterval(() => {
      void this.tick(agentMessages, receipts).catch(() =>
        this.options.logger.warn("host_instruction_tick_failed"),
      );
    }, 3000);
    this.timer.unref();
  }

  private setStopHold(agentId: string, held: boolean, unadmitted?: ActiveInstruction): void {
    void Promise.all([
      this.inbox.setStopHold(agentId, held, unadmitted),
      this.outbox.setReplyHold(agentId, held),
    ]).catch(() => {
      this.options.logger.warn({ agentId, held }, "host_instruction_stop_hold_failed");
    });
  }

  static async open(options: RuntimeOptions) {
    const file = path.join(options.paseoHome, "host-instructions", "registrations.json");
    const saved = await readInstructionFile(file, z.array(Registration).parse, []);
    const registrations = new Map(saved.map((entry) => [registrationKey(entry), entry]));
    const inbox = await HostInstructionInbox.open(options.paseoHome);
    const summaryGrants = await ActivitySummaryGrants.open(options.paseoHome);
    const writer = new InstructionFileWriter(file);
    const deliver = async (
      key: string,
      request: Exclude<Request, ListRequest | SummaryRequest | SummaryDirectory | SummaryStatus>,
    ) => {
      const separator = key.lastIndexOf(":");
      const registration = await writer.readSettled(() =>
        separator < 0 ? undefined : registrations.get(key.slice(0, separator)),
      );
      // Old outbox rows only recorded the grant ID, so their original receiver
      // cannot be established after a registration replacement.
      if (separator < 0 || (registration && deliveryKey(registration) !== key)) {
        const id = request.action === "status" ? request.id : request.instruction.id;
        return { id, state: "outcome_unknown" as const };
      }
      const receipt = await exchange(registration, request);
      if (receipt?.state === "revoked" && registration) {
        await retireRegistration(registrations, writer, registration);
      }
      return receipt;
    };
    const outbox = await HostInstructionOutbox.open(options.paseoHome, {
      submit: (key, instruction) => deliver(key, { action: "submit", instruction }),
      cancel: (key, instruction) => deliver(key, { action: "cancel", instruction }),
      status: (key, id, expiresAt) => deliver(key, { action: "status", id, expiresAt }),
    });
    const relayId = await readInstructionFile(
      instructionRelayIdentityFile(options.paseoHome),
      z.string().nullable().parse,
      null,
    );
    return new HostInstructionsRuntime(
      options,
      inbox,
      summaryGrants,
      registrations,
      writer,
      outbox,
      relayId,
    );
  }

  async manage(command: HostInstructionsCommand): Promise<ManagementResult> {
    if (this.stopped) throw new Error("Host instructions stopped");
    return this.dispatchManagement(command);
  }

  private async dispatchManagement(command: HostInstructionsCommand): Promise<ManagementResult> {
    switch (command.action) {
      case "list": {
        const grants = await this.inbox.listGrants();
        const pending = (await this.inbox.list("awaiting_approval")).flatMap(
          ({ sourceId, instruction }) => {
            if (instruction.target.kind !== "conversation") return [];
            const { agentId, workspaceId } = instruction.target;
            return [
              { id: instruction.id, sourceId, agentId, workspaceId, prompt: instruction.prompt },
            ];
          },
        );
        const titles = new Map(
          await Promise.all(
            [...new Set(pending.map(({ agentId }) => agentId))].map(async (agentId) => {
              const agent = await this.options.agentStorage.get(agentId);
              return [agentId, agent?.title ?? undefined] as const;
            }),
          ),
        );
        return {
          ...(await this.summaryGrants.list()),
          hostPolicies: grants.flatMap(({ id, sourceId, policy, workspaceOverrides }) =>
            workspaceOverrides ? [{ id, sourceId, policy, workspaceOverrides }] : [],
          ),
          grants: grants.flatMap((grant) =>
            grant.promptConversations.map((agentId) => ({
              id: grant.id,
              sourceId: grant.sourceId,
              agentId,
              policy: grant.policy,
            })),
          ),
          requests: pending.map(({ id, sourceId, agentId, workspaceId, prompt }) => ({
            id,
            sourceId,
            agentId,
            workspaceId,
            prompt,
            agentTitle: titles.get(agentId),
          })),
        };
      }
      case "grant_summary_policy":
        return this.grantSummaryPolicy(command);
      case "grant_summary": {
        if (command.sourceId === this.options.serverId) throw new Error("Choose another host");
        if (!(await this.isSummaryWorkspace(command.workspaceId))) {
          throw new Error("Choose an active workspace");
        }
        const offer = await this.getRelayOffer();
        await this.getCredentialKey();
        const grant = await this.summaryGrants.issue(
          command.sourceId,
          {
            workspaceId: command.workspaceId,
          },
          command.deferActivation,
        );
        return { registration: { ...grant, offer, workspaceId: command.workspaceId } };
      }
      case "activate_summary":
        await this.summaryGrants.activate(command.id);
        return {};
      case "revoke_summary":
        await this.summaryGrants.revoke(command.id);
        return {};
      case "set_policy": {
        if (command.sourceId === this.options.serverId) throw new Error("Choose another host");
        const ids = new Set(command.workspaceOverrides.map((rule) => rule.workspaceId));
        if (ids.size !== command.workspaceOverrides.length)
          throw new Error("Duplicate workspace override");
        const grant = await this.inbox.setHostPolicy({
          sourceId: command.sourceId,
          policy: command.policy,
          workspaceOverrides: command.workspaceOverrides,
          prepare: async () => {
            await this.getRelayOffer();
            const key = await this.getCredentialKey();
            return (id) => `${id}.${createHmac("sha256", key).update(id).digest("base64url")}`;
          },
          recoverRegistration: command.recoverRegistration,
        });
        if (!grant) return {};
        return {
          registration: { id: grant.id, offer: await this.getRelayOffer(), token: grant.token },
        };
      }
      case "grant": {
        if (command.sourceId === this.options.serverId) throw new Error("Choose another host");
        const target = await this.resolveConversation(command.agentId);
        if (!target) throw new Error("Choose an active workspace conversation");
        const offer = await this.getRelayOffer();
        const grant = await this.inbox.createGrant({
          sourceId: command.sourceId,
          policy: command.policy,
          start: {},
          promptWorkspaces: [],
          promptConversations: [target.agentId],
          excludedConversations: [],
        });
        return {
          registration: {
            id: grant.id,
            offer,
            token: grant.token,
            workspaceId: target.workspaceId,
          },
        };
      }
      case "has_registration": {
        return this.registrationWriter.readSettled(() => {
          const registration = this.registrations.get(command.id);
          return {
            hasRegistration:
              registration?.destinationId === command.destinationId &&
              !registration.agentId &&
              !registration.activitySummary,
          };
        });
      }
      case "register":
        return this.registerDestination(command);
      case "decide":
        await this.inbox.decide({
          sourceId: command.sourceId,
          instructionId: command.id,
          approve: command.approve,
        });
        this.options.logger.info(
          { requestId: command.id, sourceId: command.sourceId, approved: command.approve },
          "host_instruction_decided",
        );
        return {};
      case "revoke":
        await this.inbox.revoke(command.id, command.keepConversationGrants);
        return {};
    }
  }

  private async grantSummaryPolicy(
    command: Extract<HostInstructionsCommand, { action: "grant_summary_policy" }>,
  ) {
    if (command.sourceId === this.options.serverId) throw new Error("Choose another host");
    const ids = new Set<string>();
    const inactive: string[] = [];
    for (const rule of command.policy.overrides) {
      if (ids.has(rule.workspaceId)) throw new Error("Choose distinct active workspaces");
      ids.add(rule.workspaceId);
      if (rule.access === "allow" && !(await this.isSummaryWorkspace(rule.workspaceId)))
        inactive.push(rule.workspaceId);
    }
    const offer = await this.getRelayOffer();
    await this.getCredentialKey();
    // Check against the latest policy after async preparation. A retained
    // override never bypasses the active-workspace check at read time.
    if (inactive.some((id) => !this.summaryGrants.hasSavedAllow(command.sourceId, id)))
      throw new Error("Choose an active workspace");
    const grant = await this.summaryGrants.issue(
      command.sourceId,
      { policy: command.policy },
      command.deferActivation,
    );
    return { registration: { ...grant, offer } };
  }
  private validateRegistration(command: Extract<HostInstructionsCommand, { action: "register" }>) {
    if (command.pendingSummary && !command.activitySummary)
      throw new Error("Invalid pending registration");
    if (command.destinationId === this.options.serverId) throw new Error("Choose another host");
    if (
      command.summaryPolicy &&
      (!command.activitySummary || command.workspaceId || command.agentId)
    )
      throw new Error("Invalid activity policy registration");
    if (
      command.activitySummary &&
      !command.summaryPolicy &&
      (!command.workspaceId || command.agentId)
    ) {
      throw new Error("An activity summary registration requires a workspace ID");
    }
    if (!command.activitySummary && Boolean(command.agentId) !== Boolean(command.workspaceId)) {
      throw new Error(
        "A conversation registration requires both the conversation and workspace IDs",
      );
    }
  }
  private async receiveSummaryStatus(
    token: string,
    request: SummaryStatus,
  ): Promise<z.infer<typeof Reply>> {
    if (request.receiverId !== this.options.serverId) return { ok: false, state: "revoked" };
    const state = await this.summaryGrants.installationStatus(token, request.workspaceId);
    if (state === "active") return { ok: true, receipt: null };
    return { ok: false, state: state === "pending" ? "failed" : "revoked" };
  }

  private async receiveDirectory(
    token: string,
    request: SummaryDirectory,
  ): Promise<z.infer<typeof Reply>> {
    if (request.receiverId !== this.options.serverId) return { ok: false, state: "revoked" };
    const initial = await this.summaryGrants.authenticate(token);
    if (!initial || !("policy" in initial)) return { ok: false, state: "revoked" };
    const registry = this.options.workspaceRegistry;
    const active = await registry.listActive();
    if ((await this.summaryGrants.authenticate(token)) !== initial)
      return { ok: false, state: "revoked" };
    const ids = active
      .flatMap((record) => {
        const id = record.workspaceId;
        const current = registry.peekSync ? registry.peekSync(id) : record;
        return current &&
          !current.archivedAt &&
          !current.background &&
          (!request.after || id > request.after) &&
          sharesWorkspace(initial, id)
          ? [id]
          : [];
      })
      .sort();
    return {
      ok: true,
      receipt: null,
      workspaceIds: ids.slice(0, 100),
      nextCursor: ids.length > 100 ? ids[99] : undefined,
    };
  }
  private async discoverSummaries(
    registrations: Registration[],
    serverId?: string,
    afterWorkspaceId?: string,
  ) {
    let nextWorkspaceId: string | undefined;
    const entries: { serverId: string; workspaceId: string }[] = [];
    const unavailable: string[] = [];
    let truncated = registrations.length > 100;
    for (const entry of registrations.slice(0, 100)) {
      if (entry.workspaceId) {
        entries.push({ serverId: entry.destinationId, workspaceId: entry.workspaceId });
      } else if (entry.summaryPolicy) {
        const result = await exchangeFrame(entry, {
          action: "summary_directory",
          receiverId: entry.destinationId,
          after: afterWorkspaceId,
        });
        if (result?.ok === false && result.state === "revoked") {
          await retireRegistration(this.registrations, this.registrationWriter, entry);
          continue;
        }
        if (
          !result?.ok ||
          !result.workspaceIds ||
          this.registrations.get(registrationKey(entry)) !== entry
        ) {
          unavailable.push(entry.destinationId);
          continue;
        }
        for (const workspaceId of result.workspaceIds)
          entries.push({ serverId: entry.destinationId, workspaceId });
        if (result.nextCursor) {
          truncated = true;
          if (serverId) nextWorkspaceId = result.nextCursor;
        }
      }
      if (entries.length > 100) {
        truncated = true;
        break;
      }
    }
    return {
      registrations: entries.slice(0, 100),
      truncated,
      ...(nextWorkspaceId ? { nextWorkspaceId } : {}),
      ...(unavailable.length ? { unavailable } : {}),
    };
  }

  private async registerDestination(
    command: Extract<HostInstructionsCommand, { action: "register" }>,
  ): Promise<ManagementResult> {
    this.validateRegistration(command);
    const registration = Registration.parse(command);
    const receiverKey = deliveryKey(registration);
    const key = registrationKey(registration);
    const existing = this.registrations.get(key);
    if (
      (registration.activitySummary || existing?.activitySummary) &&
      existing &&
      (existing.activitySummary !== registration.activitySummary ||
        existing.workspaceId !== registration.workspaceId ||
        deliveryKey(existing) !== receiverKey)
    ) {
      throw new Error("Activity summary receiver identity changed");
    }
    await this.storeRegistration(registration);
    return {};
  }

  private async storeRegistration(registration: Registration) {
    if (registration.activitySummary && !registration.pendingSummary) {
      for (const [previousKey, previous] of this.registrations) {
        if (
          previous.activitySummary &&
          !previous.pendingSummary &&
          previous.destinationId === registration.destinationId &&
          (registration.summaryPolicy ||
            previous.summaryPolicy ||
            previous.workspaceId === registration.workspaceId)
        ) {
          this.registrations.delete(previousKey);
        }
      }
    }
    this.registrations.set(registrationKey(registration), registration);
    await this.registrationWriter.persist([...this.registrations.values()]);
  }

  async listDestinations({ serverId, afterAgentId }: { serverId?: string; afterAgentId?: string }) {
    if (afterAgentId && !serverId) throw new Error("Specify the host for this target cursor");
    const registrations = await this.registrationWriter.readSettled(() =>
      [...this.registrations.values()].filter(
        (entry) => !entry.activitySummary && (!serverId || entry.destinationId === serverId),
      ),
    );
    const pages = await Promise.all(
      registrations
        .filter((entry) => !entry.agentId)
        .map(async (entry) => {
          const { targets, nextCursor } = await this.discover(entry, { afterAgentId });
          return { destinationId: entry.destinationId, targets, nextCursor };
        }),
    );
    const hostPolicies = await this.registrationWriter.readSettled(
      () =>
        new Set(
          [...this.registrations.values()]
            .filter((entry) => !entry.agentId && !entry.activitySummary)
            .map((entry) => entry.destinationId),
        ),
    );
    const legacyTargets = registrations.flatMap(({ destinationId, agentId, workspaceId }) =>
      agentId && workspaceId && !afterAgentId && !hostPolicies.has(destinationId)
        ? [{ destinationId, agentId, workspaceId }]
        : [],
    );
    const hostTargets = pages.flatMap(({ destinationId, targets }) =>
      targets.map((target) => ({ destinationId, ...target })),
    );
    const unique = new Map(
      [...legacyTargets, ...hostTargets].map((entry) => [
        JSON.stringify([entry.destinationId, entry.agentId]),
        entry,
      ]),
    );
    const nextPages = new Map<string, string>();
    for (const { destinationId, nextCursor } of pages) {
      if (!nextCursor) continue;
      const previous = nextPages.get(destinationId);
      if (!previous || nextCursor < previous) nextPages.set(destinationId, nextCursor);
    }
    return {
      targets: [...unique.values()],
      ...(nextPages.size > 0
        ? {
            nextPages: [...nextPages].map(([destinationId, cursor]) => ({
              serverId: destinationId,
              afterAgentId: cursor,
            })),
          }
        : {}),
    };
  }

  private async discover(
    entry: Registration,
    filters: Omit<ListRequest, "action"> = {},
  ): Promise<TargetPage> {
    const key = registrationKey(entry);
    const firstPage = !filters.afterAgentId && !filters.agentId;
    const result = await exchangeFrame(entry, { action: "list", ...filters });
    if (!result) {
      const previous = this.discoveredTargets.get(key);
      if (firstPage && previous) return previous;
      return {
        targets: previous?.targets.filter((target) => target.agentId === filters.agentId) ?? [],
      };
    }
    if (!result.ok) {
      this.discoveredTargets.delete(key);
      if (result.state === "revoked") {
        await retireRegistration(this.registrations, this.registrationWriter, entry);
      }
      return { targets: [] };
    }
    const targets = result.targets ?? [];
    // COMPAT(hostInstructionTargetPages): added in v0.19.0, remove after 2027-06-01.
    // Older receivers ignore the filters, so discard rows outside the requested range.
    const page = {
      targets: targets.filter(
        (target) =>
          (!filters.afterAgentId || target.agentId > filters.afterAgentId) &&
          (!filters.agentId || target.agentId === filters.agentId),
      ),
      nextCursor: result.nextCursor,
    };
    if (firstPage) this.discoveredTargets.set(key, page);
    return page;
  }

  // A register acknowledgement may be lost. Keep the working registration
  // until the owner confirms the new credential, including after restart.
  private async reconcileSummaryRegistrations(serverId?: string) {
    const pending = await this.registrationWriter.readSettled(() =>
      [...this.registrations.values()].filter(
        (entry) =>
          entry.pendingSummary &&
          entry.activitySummary &&
          (!serverId || entry.destinationId === serverId),
      ),
    );
    for (const entry of pending) {
      const result = await exchangeFrame(entry, {
        action: "summary_status",
        receiverId: entry.destinationId,
        workspaceId: entry.workspaceId,
      });
      if (this.registrations.get(registrationKey(entry)) !== entry) continue;
      if (result?.ok) await this.storeRegistration({ ...entry, pendingSummary: undefined });
      else if (result?.state === "revoked")
        await retireRegistration(this.registrations, this.registrationWriter, entry);
    }
  }

  async listActivitySummaries({
    afterWorkspaceId,
    serverId,
    workspaceId,
    since,
    cursor,
  }: {
    afterWorkspaceId?: string;
    serverId?: string;
    workspaceId?: string;
    since?: number;
    cursor?: string;
  }) {
    if (afterWorkspaceId && (!serverId || workspaceId))
      throw new Error("Specify only serverId to continue discovery");
    if (cursor && since !== undefined) throw new Error("Continue with the cursor alone");
    if ((!serverId || !workspaceId) && (workspaceId || since !== undefined || cursor)) {
      throw new Error("Specify the receiver and workspace for an activity page");
    }
    await this.reconcileSummaryRegistrations(serverId);
    const registrations = await this.registrationWriter.readSettled(() =>
      [...this.registrations.values()].filter(
        (entry) =>
          entry.activitySummary &&
          !entry.pendingSummary &&
          (!serverId || entry.destinationId === serverId),
      ),
    );
    if (!serverId || !workspaceId) {
      return this.discoverSummaries(registrations, serverId, afterWorkspaceId);
    }
    return this.readActivityPage({ serverId, workspaceId, since, cursor }, registrations);
  }

  private async readActivityPage(
    {
      serverId,
      workspaceId,
      since,
      cursor,
    }: { serverId: string; workspaceId: string; since?: number; cursor?: string },
    registrations: Registration[],
  ) {
    const target = { serverId, workspaceId };
    const registration =
      registrations.findLast((entry) => entry.summaryPolicy) ??
      registrations.findLast((entry) => entry.workspaceId === workspaceId);
    if (!registration) return { ...target, coverage: "denied" as const };
    const result = await exchangeFrame(registration, {
      action: "activity_summary",
      receiverId: serverId,
      workspaceId,
      since,
      cursor,
    });
    const current = await this.registrationWriter.readSettled(
      () => this.registrations.get(registrationKey(registration)) === registration,
    );
    if (!current) return { ...target, coverage: "unknown" as const };
    if (result?.ok === false && result.state === "revoked") {
      await retireRegistration(this.registrations, this.registrationWriter, registration);
      return { ...target, coverage: "denied" as const };
    }
    if (result?.ok === false && result.state === "denied")
      return { ...target, coverage: "denied" as const };
    if (!result?.ok || !result.activity) return { ...target, coverage: "unknown" as const };
    return { ...target, coverage: "available" as const, ...result.activity };
  }

  async submit({
    replyBehavior = "steer",
    callerAgentId,
    destinationId,
    agentId,
    prompt,
    workspaceId,
  }: {
    callerAgentId?: string | null;
    replyBehavior?: HostReplyBehavior;
    destinationId: string;
    agentId: string;
    prompt: string;
    workspaceId?: string;
  }) {
    const entries = await this.registrationWriter.readSettled(() =>
      [...this.registrations.values()].filter(
        (registration) =>
          !registration.activitySummary && registration.destinationId === destinationId,
      ),
    );
    const host = entries.findLast((registration) => !registration.agentId);
    const conversation = entries.findLast((registration) => registration.agentId === agentId);
    // Check for revocation before choosing when both credentials could route this instruction.
    // A missing response leaves the host credential eligible for offline queueing.
    const targets =
      host && (conversation || !workspaceId)
        ? (await this.discover(host, { agentId })).targets
        : [];
    const entry = await this.registrationWriter.readSettled(() =>
      [host, conversation].find(
        (candidate) =>
          candidate && this.registrations.get(registrationKey(candidate)) === candidate,
      ),
    );
    if (!entry) throw new Error("This conversation has no instruction grant");
    // Reimporting can move a conversation without changing its ID. The receiver
    // validates the supplied placement; the registration is an offline fallback.
    const targetWorkspace =
      workspaceId ??
      entry.workspaceId ??
      targets.find((target) => target.agentId === agentId)?.workspaceId ??
      conversation?.workspaceId;
    if (!targetWorkspace)
      throw new Error(
        "Conversation unavailable. List instruction targets first or pass its workspace ID",
      );
    return this.outbox.submit(
      deliveryKey(entry),
      {
        target: { kind: "conversation", workspaceId: targetWorkspace, agentId },
        prompt,
      },
      callerAgentId ? { agentId: callerAgentId, destinationId, replyBehavior } : undefined,
    );
  }

  async reply(agentId: string, sourceId: string, id: string, text: string) {
    const active = this.active.get(agentId);
    await this.inbox.reply({
      sourceId,
      instructionId: id,
      agentId,
      text,
      admitted: active?.sourceId === sourceId && active.id === id && active.admitted,
    });
    return { id };
  }

  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.stopped = true;
    clearInterval(this.timer);
    this.unsubscribeStop?.();
    this.unsubscribeTurns?.();
    // Once admission is closed, these claims cannot run. Release them without
    // waiting for a provider to finish loading a session during shutdown.
    const unadmitted = [...this.active.values()].filter((dispatch) => !dispatch.admitted);
    for (const dispatch of unadmitted) dispatch.releaseQueueOnShutdown?.();
    this.closing = this.closeRelayAndRelease(unadmitted);
    return this.closing;
  }

  private async closeRelayAndRelease(unadmitted: ActiveInstruction[]) {
    const results = await Promise.allSettled([
      this.relay?.stop(),
      this.inbox.flush(),
      this.outbox.settled(),
      this.summaryGrants.flush(),
      ...unadmitted.map(async ({ claim, sourceId, id }) => {
        if ((await claim)?.state === "dispatching") await this.inbox.markBusy(sourceId, id);
        return undefined;
      }),
    ]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
  }

  private getCredentialKey(): Promise<string> {
    this.credentialKey ??= this.loadCredentialKey().catch((error: unknown) => {
      this.credentialKey = undefined;
      throw error;
    });
    return this.credentialKey;
  }

  private async loadCredentialKey() {
    const file = path.join(this.options.paseoHome, "host-instructions", "credential-key.json");
    const key = await readInstructionFile(file, z.string().min(43).nullable().parse, null);
    if (key) return key;
    const generated = randomBytes(32).toString("base64url");
    await new InstructionFileWriter(file).persist(generated);
    return generated;
  }

  private async getRelayOffer(): Promise<string> {
    const config = this.options.relay();
    if (!config.enabled) throw new Error("Enable relay on the receiving host first");
    this.relayReady ??= this.startRelay(config).catch((error: unknown) => {
      this.relayReady = undefined;
      throw error;
    });
    const daemonPublicKeyB64 = await this.relayReady;
    const current = this.options.relay();
    if (!current.enabled || this.stopped || !this.relayId)
      throw new Error("Instruction channel is unavailable");
    this.relay?.reconfigure(current);
    const offer = await createConnectionOfferV2({
      serverId: this.relayId,
      daemonPublicKeyB64,
      relay: { endpoint: current.publicEndpoint, useTls: current.publicUseTls },
      minimumSecurityMode: "protected",
    });
    return encodeOfferToFragmentUrl({ offer, appBaseUrl: "https://app.paseo.sh" });
  }

  private async startRelay(config: RelayRuntimeConfig) {
    const home = path.join(this.options.paseoHome, "host-instructions");
    const key = await loadOrCreateDaemonKeyPair(home, this.options.logger);
    const routeId = this.relayId ?? `srv_${randomBytes(9).toString("base64url")}`;
    if (!this.relayId) {
      await new InstructionFileWriter(instructionRelayIdentityFile(this.options.paseoHome)).persist(
        routeId,
      );
      this.relayId = routeId;
    }
    const clients = new Set<() => void>();
    if (this.stopped) throw new Error("Host instructions stopped");
    this.relay = createRelayRuntime({
      config,
      logger: this.options.logger,
      clients: {
        count: () => clients.size,
        disconnect: () => {
          for (const close of clients) close();
          clients.clear();
        },
      },
      serverId: routeId,
      attachSocket: (socket) =>
        admitSecuredRelaySocket(
          socket,
          {
            daemonKeyPair: key.keyPair,
            requireProtectedMode: () => true,
            logger: this.options.logger,
          },
          async ({ socket: secured }) => {
            const close = () => secured.terminate();
            clients.add(close);
            secured.once("close", () => clients.delete(close));
            let received = false;
            const timer = setTimeout(() => secured.terminate(), 8000);
            timer.unref();
            secured.once("close", () => clearTimeout(timer));
            secured.on("error", () => secured.terminate());
            secured.on("message", (value) => {
              if (received) return;
              received = true;
              void this.receive(value)
                .then(
                  async (reply) => {
                    await secured.send(JSON.stringify(reply));
                    return secured.close();
                  },
                  (error: unknown) =>
                    error instanceof InstructionPersistenceError
                      ? secured.close(1011, "Instruction storage unavailable")
                      : secured.close(1008, "Invalid instruction"),
                )
                .catch(() => secured.terminate());
            });
          },
        ),
    });
    this.relay.start();
    return key.publicKeyB64;
  }

  private async receive(value: unknown): Promise<z.infer<typeof Reply>> {
    if (
      typeof value !== "string" ||
      value.length > 200_000 ||
      this.stopped ||
      !this.options.relay().enabled
    ) {
      throw new Error("Instruction channel is unavailable");
    }
    const { token, request } = Frame.parse(JSON.parse(value));
    if (request.action === "summary_status") return this.receiveSummaryStatus(token, request);
    if (request.action === "summary_directory") return this.receiveDirectory(token, request);
    if (request.action === "activity_summary") return this.receiveSummary(token, request);
    const principal = await this.inbox.authenticate(token);
    if (!principal) return { ok: false, state: "revoked" };
    try {
      if (request.action === "list") {
        return { ok: true, receipt: null, ...(await this.getSharedTargets(principal, request)) };
      }
      if (request.action === "status") {
        const receipt = await this.inbox.status(principal, request.id);
        if (!receipt && request.expiresAt <= Date.now()) {
          return { ok: true, receipt: { id: request.id, state: "expired" } };
        }
        return { ok: true, receipt };
      }
      if (request.action === "cancel") {
        return {
          ok: true,
          receipt: await this.inbox.cancelDelivery({
            principal,
            input: request.instruction,
            canWithdrawClaim: (claimed) => {
              const active = claimed.agentId ? this.active.get(claimed.agentId) : undefined;
              return (
                active?.sourceId === claimed.sourceId &&
                active.id === claimed.instruction.id &&
                !active.admitted
              );
            },
          }),
        };
      }
      await this.inbox.submit({
        principal,
        input: request.instruction,
        validateTarget: async (target) => {
          if (target.kind !== "conversation") return false;
          // A sender may supply a workspace ID, but the receiver owns conversation placement.
          return (
            (await this.resolveConversation(target.agentId))?.workspaceId === target.workspaceId
          );
        },
      });
      return { ok: true, receipt: await this.inbox.status(principal, request.instruction.id) };
    } catch (error) {
      // The previous state can still be on disk. Close without issuing a terminal receipt.
      if (error instanceof InstructionPersistenceError) throw error;
      if (request.action !== "list") return { ok: true, receipt: null };
      return { ok: false, state: "failed" };
    }
  }

  private async isSummaryWorkspace(workspaceId: string) {
    const workspace = await this.options.workspaceRegistry.get(workspaceId);
    return Boolean(workspace && !workspace.archivedAt && !workspace.background);
  }

  private async receiveSummary(
    token: string,
    request: SummaryRequest,
  ): Promise<z.infer<typeof Reply>> {
    const { workspaceId, receiverId } = request;
    const grant = await this.summaryGrants.authenticate(token);
    if (receiverId !== this.options.serverId || !grant) {
      return { ok: false, state: "revoked" };
    }
    if (!sharesWorkspace(grant, workspaceId)) return { ok: false, state: "denied" };
    const window = summaryWindow(request, await this.getCredentialKey(), token);
    if (!window || !(await this.isSummaryWorkspace(workspaceId)))
      return { ok: false, state: "failed" };
    const { agentStorage, workspaceRegistry, agentManager } = this.options;
    // The cutoff was captured above. Publish already pending records before reading the page.
    await agentStorage.flush();
    const agents = await agentStorage.listByWorkspaces([workspaceId]);
    if ((await this.summaryGrants.authenticate(token)) !== grant) {
      return { ok: false, state: "revoked" };
    }
    const workspace = workspaceRegistry.peekSync?.(workspaceId);
    if (workspace === null || workspace?.archivedAt || workspace?.background) {
      return { ok: false, state: "failed" };
    }
    const rows = agents.flatMap(({ id }) => {
      // Placement can change while the final grant check waits for disk.
      const agent = agentStorage.peekSync(id);
      if (!agent) return [];
      const row = projectActivityRow(workspaceId, agent, agentManager.getAgent(id));
      return row ? [row] : [];
    });
    return { ok: true, receipt: null, activity: paginateSummary(rows, window) };
  }

  private async getSharedTargets(
    principal: NonNullable<Awaited<ReturnType<HostInstructionInbox["authenticate"]>>>,
    { afterAgentId, agentId }: ListRequest,
  ): Promise<TargetPage> {
    const workspaces = new Map(
      (await this.options.workspaceRegistry.listActive()).map((workspace) => [
        workspace.workspaceId,
        workspace,
      ]),
    );
    const candidates: ConversationTarget[] = [];
    const agents = agentId
      ? [await this.options.agentStorage.get(agentId)]
      : (await this.options.agentStorage.listActive()).toSorted((left, right) => {
          if (left.id === right.id) return 0;
          return left.id < right.id ? -1 : 1;
        });
    const providers = this.options.agentManager.getRegisteredProviderIds();
    for (const agent of agents) {
      if (!agent || (afterAgentId && agent.id <= afterAgentId)) continue;
      if (!agent.workspaceId || agent.internal || agent.archivedAt || agent.background) continue;
      if (
        !this.options.agentManager.getAgent(agent.id) &&
        !isStoredAgentProviderAvailable(agent, providers)
      )
        continue;
      const workspace = workspaces.get(agent.workspaceId);
      if (!workspace || workspace.background) continue;
      candidates.push({
        agentId: agent.id,
        workspaceId: workspace.workspaceId,
        workspaceName: (workspace.title ?? workspace.displayName).slice(0, 1024),
        title: agent.title?.slice(0, 1024),
      });
    }
    const eligible = await this.inbox.discover(principal, candidates);
    return paginateTargets(eligible);
  }

  private async tick(
    agentMessages: Pick<AgentMessageDelivery, "sendDirect" | "enqueue">,
    receipts: MessageReceipts,
  ) {
    if (this.stopped || this.busy) return;
    this.busy = true;
    void Promise.allSettled(
      this.outbox.pendingRegistrations().map((key) => this.outbox.flush(key, () => !this.stopped)),
    );
    try {
      await this.outbox
        .deliverReplies(async ({ agentId, destinationId, id, text, replyBehavior }) => {
          if (this.stopped) throw new AgentManagerShuttingDownError();
          if (!(await this.resolveConversation(agentId))) return;
          const messageId = `host-reply-${id}`;
          const request = { destinationId, id, text };
          let deferred = false;
          await receipts.accept({
            agentId,
            messageId,
            request,
            admit: async () => {
              if (
                this.stopped ||
                this.outbox.isReplyHeld(id) ||
                this.options.agentManager.getAgent(agentId)?.pendingPermissions.size
              ) {
                deferred = true;
                return;
              }
              await agentMessages.enqueue({
                // Older outbox entries retain their original queue behavior.
                activeTurnBehavior: replyBehavior ?? "queue",
                recipientId: agentId,
                messageId,
                fingerprint: fingerprintRequest(request),
                source: { kind: "host-instruction", serverId: destinationId },
                text: `Reply to host instruction ${id}:\n\n${text}`,
                unarchive: false,
              });
            },
          });
          if (deferred) return false as const;
        })
        .catch(() => this.options.logger.warn("host_instruction_reply_queue_failed"));
      const relayEnabled = this.options.relay().enabled;
      // Previously issued credentials must still receive a permanent rejection after revocation.
      if (relayEnabled && this.relayId) await this.getRelayOffer();
      if (this.stopped) return;
      this.relay?.reconfigure(this.options.relay());
      const requests = await this.inbox.list("queued");
      if (this.stopped) return;
      for (const { sourceId, instruction, heldAfterStop } of requests) {
        if (heldAfterStop || instruction.target.kind !== "conversation") continue;
        const agentId = instruction.target.agentId;
        if (this.active.has(agentId)) continue;
        const dispatch = { sourceId, id: instruction.id, admitted: false };
        this.active.set(agentId, dispatch);
        void this.dispatch(dispatch, instruction, agentMessages)
          .catch(() =>
            this.options.logger.warn(
              { requestId: instruction.id },
              "host_instruction_dispatch_failed",
            ),
          )
          .finally(() => this.active.delete(agentId));
      }
    } finally {
      this.busy = false;
    }
  }

  private async resolveConversation(agentId: string) {
    const agent = await this.options.agentStorage.get(agentId);
    if (!agent?.workspaceId || agent.archivedAt || agent.internal) return null;
    const workspace = await this.options.workspaceRegistry.get(agent.workspaceId);
    if (!workspace || workspace.archivedAt) return null;
    return { kind: "conversation" as const, workspaceId: workspace.workspaceId, agentId };
  }

  private async dispatch(
    active: ActiveInstruction,
    instruction: z.infer<typeof HostInstructionSchema>,
    agentMessages: Pick<AgentMessageDelivery, "sendDirect">,
  ) {
    const { sourceId } = active;
    const { target, id } = instruction;
    if (target.kind !== "conversation") return;
    const { agentStorage, agentManager, logger } = this.options;
    const live = agentManager.getAgent(target.agentId);
    if (live?.pendingPermissions.size || agentManager.hasInFlightRun(target.agentId)) return;
    const currentTarget = await this.resolveConversation(target.agentId);
    if (this.stopped) return;
    active.claim = this.inbox.claim(sourceId, id, currentTarget);
    const claim = await active.claim;
    if (this.stopped || claim?.state !== "dispatching") return;
    let blockedByPermission = false;
    let placementChanged = false;
    try {
      const result = await agentMessages.sendDirect(
        {
          recipientId: target.agentId,
          prompt: `Host instruction from ${sourceId}. To send an explicit reply, use reply_host_instruction with sourceId "${sourceId}" and id "${id}".\n\n${instruction.prompt}`,
          source: { kind: "host-instruction", serverId: sourceId },
          messageId: claim.messageId,
          unarchive: false,
        },
        async (joined) => {
          if (this.stopped) throw new AgentManagerShuttingDownError();
          // Let the message queue reclaim its riders even if session loading is still blocked.
          const abandoned = new Promise<never>((_resolve, reject) => {
            active.releaseQueueOnShutdown = () => reject(new AgentManagerShuttingDownError());
          });
          return Promise.race([
            abandoned,
            sendPreparedPromptToAgent({
              agentManager,
              agentStorage,
              agentId: target.agentId,
              prompt: joined.prompt,
              uploadedImages: joined.uploadedImages,
              sessionMode: joined.sessionMode,
              runOptions: { clientMessageId: claim.messageId },
              idleOnly: true,
              // A host instruction cannot reopen an archived conversation.
              unarchive: false,
              rejectArchived: true,
              allowOutOfBand: false,
              admit: () => {
                if (this.stopped || !this.inbox.canDispatch(sourceId, id)) return false;
                // Loading or queueing can race a reimport that keeps the conversation ID.
                const recipient = agentManager.getAgent(target.agentId);
                if (recipient?.workspaceId !== target.workspaceId) {
                  placementChanged = true;
                  return false;
                }
                if (recipient.pendingPermissions.size) {
                  blockedByPermission = true;
                  return false;
                }
                active.admitted = true;
                return true;
              },
              logger,
            }).then(async (dispatch) => {
              if (dispatch.disposition !== "turn_started") {
                throw new Error("Expected an instruction turn");
              }
              await waitForAgentRunStartWithTimeout(agentManager, target.agentId, dispatch.started);
              return dispatch;
            }),
          ]);
        },
      );
      if (result.disposition !== "turn_started") {
        // Only the restricted inbox can authorize and cancel a host instruction before admission.
        throw new Error("Host instruction did not start its own turn");
      }
      await this.inbox.markRunning(sourceId, id, target.agentId);
      await this.inbox.finish(sourceId, id, await result.finished);
      logger.info(
        { requestId: id, sourceId, agentId: target.agentId },
        "host_instruction_dispatched",
      );
    } catch (error) {
      // close() owns releasing claims that never passed admission.
      if (this.stopped && !active.admitted) return;
      active.claim = undefined;
      if (
        error instanceof AgentTurnBusyError ||
        (!active.admitted &&
          (blockedByPermission ||
            error instanceof AgentManagerShuttingDownError ||
            !this.inbox.canDispatch(sourceId, id)))
      ) {
        await this.inbox.markBusy(sourceId, id);
      } else {
        await this.inbox.finish(sourceId, id, placementChanged ? "failed" : "outcome_unknown");
      }
    }
  }
}

function paginateTargets(eligible: ConversationTarget[]): TargetPage {
  const targets: ConversationTarget[] = [];
  // Leave room for framing metadata below the reply reader's 200,000-character limit.
  let remainingCharacters = 180_000;
  for (const target of eligible) {
    remainingCharacters -= JSON.stringify(target).length + 1;
    if (targets.length >= 200 || (targets.length > 0 && remainingCharacters < 0)) {
      return { targets, nextCursor: targets.at(-1)?.agentId };
    }
    targets.push(target);
  }
  return { targets };
}

async function retireRegistration(
  registrations: Map<string, Registration>,
  writer: InstructionFileWriter,
  entry: Registration,
) {
  const key = registrationKey(entry);
  if (registrations.get(key) !== entry) return;
  registrations.delete(key);
  await writer.persist([...registrations.values()]);
}

async function exchange(
  registration: Registration | undefined,
  request: Exclude<Request, ListRequest | SummaryRequest | SummaryDirectory | SummaryStatus>,
) {
  const id = request.action === "status" ? request.id : request.instruction.id;
  if (!registration) return { id, state: "revoked" as const };
  const result = await exchangeFrame(registration, request);
  if (!result) return null;
  return result.ok
    ? result.receipt
    : { id, state: result.state === "denied" ? ("failed" as const) : result.state };
}

function exchangeFrame(registration: Registration, request: Request) {
  type Receipt = z.infer<typeof Reply> | null;
  let resolve!: (receipt: Receipt) => void;
  const promise = new Promise<Receipt>((complete) => {
    resolve = complete;
  });
  const transport = createHostTransportFactory(registration.offer)({
    url: "ws://instruction-relay",
  });
  let finished = false;
  const finish = (receipt: Receipt) => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    resolve(receipt);
    transport.close();
  };
  const timer = setTimeout(() => finish(null), 8000);
  transport.onClose(() => finish(null));
  transport.onError(() => finish(null));
  transport.onOpen(async () => {
    try {
      await transport.send(JSON.stringify({ token: registration.token, request }));
    } catch {
      finish(null);
    }
  });
  transport.onMessage((value) => {
    try {
      if (typeof value !== "string" || value.length > 200_000) {
        finish(null);
        return;
      }
      const reply = Reply.parse(JSON.parse(value));
      finish(reply);
    } catch {
      finish(null);
    }
  });
  return promise;
}
