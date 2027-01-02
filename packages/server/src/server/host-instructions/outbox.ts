import { AgentMessageWithdrawnError } from "../agent/agent-messages/index.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  InstructionFileWriter,
  InstructionReceiptArchive,
  readInstructionFile,
} from "./storage.js";
import {
  HOST_INSTRUCTION_TTL_MS,
  HostInstructionSchema,
  HostInstructionStateSchema,
  type HostInstruction,
} from "./inbox.js";

export const HostInstructionReceiptSchema = z.object({
  id: z.uuid(),
  state: HostInstructionStateSchema,
  reply: z.string().max(32_768).optional(),
});
export const HostInstructionOutboxStatusSchema = HostInstructionReceiptSchema.extend({
  state: HostInstructionStateSchema.or(z.literal("waiting_for_host")),
  cancellationPending: z.boolean(),
});

export const HostReplyBehaviorSchema = z.enum(["steer", "queue"]);
export type HostReplyBehavior = z.infer<typeof HostReplyBehaviorSchema>;

const Outgoing = z.object({
  registrationId: z.string().min(1).max(256),
  instruction: HostInstructionSchema,
  origin: z
    .object({
      agentId: z.string().min(1),
      destinationId: z.string().min(1),
      replyBehavior: HostReplyBehaviorSchema.optional(),
    })
    .optional(),
  replyHeld: z.boolean().optional(),
  replyQueued: z.boolean().optional(),
  attempted: z.boolean(),
  cancellationPending: z.boolean(),
  receipt: HostInstructionReceiptSchema.optional(),
});
const OutboxFile = z.array(Outgoing);

type OutgoingInstruction = z.infer<typeof Outgoing>;
type InstructionReceipt = z.infer<typeof HostInstructionReceiptSchema>;

export interface HostInstructionTransport {
  // A missing receipt indicates that the target cannot confirm the operation yet.
  submit(registrationId: string, instruction: HostInstruction): Promise<InstructionReceipt | null>;
  status(registrationId: string, id: string, expiresAt: number): Promise<InstructionReceipt | null>;
  // A confirmed cancellation must also prevent late submissions with the same id.
  cancel(registrationId: string, instruction: HostInstruction): Promise<InstructionReceipt | null>;
}

function terminal(state: InstructionReceipt["state"] | undefined): boolean {
  return (
    state !== undefined &&
    state !== "awaiting_approval" &&
    state !== "queued" &&
    state !== "dispatching" &&
    state !== "running"
  );
}

function pendingReply(entry: OutgoingInstruction) {
  return entry.origin && entry.receipt?.reply && !entry.replyQueued;
}

/** The daemon's connection scheduler calls flush when a registration is reachable. */
export class HostInstructionOutbox {
  private readonly flushing = new Map<string, Promise<void>>();

  private constructor(
    private requests: OutgoingInstruction[],
    private readonly writer: InstructionFileWriter,
    private readonly archive: InstructionReceiptArchive<OutgoingInstruction>,
    private readonly transport: HostInstructionTransport,
    private readonly now: () => number,
  ) {}

  static async open(
    paseoHome: string,
    transport: HostInstructionTransport,
    now: () => number = Date.now,
  ) {
    const file = path.join(paseoHome, "host-instructions", "outbox.json");
    const requests = await readInstructionFile(file, OutboxFile.parse, []);
    const archive = new InstructionReceiptArchive({
      directory: path.join(path.dirname(file), "outbox-receipts"),
      parse: Outgoing.parse,
      key: (entry) => entry.instruction.id,
      isTerminal: (entry) => terminal(entry.receipt?.state) && !pendingReply(entry),
    });
    const outbox = new HostInstructionOutbox(
      requests,
      new InstructionFileWriter(file),
      archive,
      transport,
      now,
    );
    if (archive.partition(requests).archived.length) await outbox.commit(requests);
    return outbox;
  }

  async submit(
    registrationId: string,
    input: Pick<HostInstruction, "target" | "prompt">,
    origin?: OutgoingInstruction["origin"],
  ) {
    const request = Outgoing.parse({
      registrationId,
      origin,
      instruction: {
        ...input,
        id: randomUUID(),
        expiresAt: this.now() + HOST_INSTRUCTION_TTL_MS,
      },
      attempted: false,
      cancellationPending: false,
    });
    await this.commit([...this.requests, request]);
    return this.status(request.instruction.id, origin?.agentId);
  }

  async status(id: string, callerAgentId?: string | null) {
    return this.writer.readWithFallback({
      read: () => this.findRequest(id),
      load: () => this.archive.read(id),
      withValue: async (request) => {
        if (!request || (request.origin && request.origin.agentId !== callerAgentId))
          throw new Error("Outgoing instruction does not exist");
        if (!request.attempted && !request.receipt && this.now() >= request.instruction.expiresAt) {
          await this.update(id, { receipt: { id, state: "expired" } });
          return { id, state: "expired" as const, cancellationPending: false };
        }
        return {
          id,
          state: request.receipt?.state ?? "waiting_for_host",
          cancellationPending: request.cancellationPending,
          reply: request.receipt?.reply,
        };
      },
    });
  }

  async cancel(id: string, callerAgentId?: string | null) {
    const status = await this.status(id, callerAgentId);
    const request = this.findRequest(id);
    if (!request || terminal(request.receipt?.state) || request.receipt?.state === "running")
      return status;
    if (request.attempted) {
      await this.update(id, { cancellationPending: true });
    } else {
      await this.update(id, { receipt: { id, state: "cancelled" } });
    }
    return this.status(id, callerAgentId);
  }

  // A reply may arrive long after Stop, before the local message queue has a row to hold.
  async setReplyHold(agentId: string, held: boolean): Promise<void> {
    const affected = (entry: OutgoingInstruction) =>
      entry.origin?.agentId === agentId && !entry.replyQueued && Boolean(entry.replyHeld) !== held;
    if (!this.requests.some(affected)) return;
    await this.commit(
      this.requests.map((entry) => (affected(entry) ? { ...entry, replyHeld: held } : entry)),
    );
  }

  isReplyHeld(id: string): boolean {
    return this.findRequest(id)?.replyHeld === true;
  }

  settled(): Promise<void> {
    return this.writer.settled();
  }

  // Keep terminal receipts active until the local queue owns the reply.
  async deliverReplies(
    enqueue: (reply: {
      agentId: string;
      destinationId: string;
      replyBehavior?: HostReplyBehavior;
      id: string;
      text: string;
    }) => Promise<void | false>,
  ) {
    const pending = await this.writer.readSettled(() => this.requests.filter(pendingReply));
    const failures: unknown[] = [];
    for (const request of pending) {
      const { origin, receipt } = request;
      if (!origin || !receipt?.reply || this.isReplyHeld(receipt.id)) continue;
      try {
        const accepted = await enqueue({ ...origin, id: receipt.id, text: receipt.reply });
        if (accepted === false) continue;
      } catch (error) {
        // Withdrawing the local queue row ends delivery even if enqueue was still
        // waiting for its first dispatch attempt. Other failures remain retryable.
        if (!(error instanceof AgentMessageWithdrawnError && error.reason === "withdrawn")) {
          failures.push(error);
          continue;
        }
      }
      await this.update(receipt.id, { replyQueued: true });
    }
    if (failures.length) throw new AggregateError(failures, "Reply handoff failed");
  }

  pendingRegistrations(): string[] {
    return [
      ...new Set(
        this.requests
          .filter(
            (request) =>
              !terminal(request.receipt?.state) && !this.flushing.has(request.registrationId),
          )
          .map((request) => request.registrationId),
      ),
    ];
  }

  flush(registrationId: string, canContinue: () => boolean = () => true): Promise<void> {
    const pending = this.flushing.get(registrationId);
    if (pending) return pending;
    const operation = this.deliver(registrationId, canContinue).finally(() => {
      this.flushing.delete(registrationId);
    });
    this.flushing.set(registrationId, operation);
    return operation;
  }

  private async deliver(registrationId: string, canContinue: () => boolean): Promise<void> {
    for (const request of this.requests.filter(
      (entry) => entry.registrationId === registrationId && !terminal(entry.receipt?.state),
    )) {
      if (!canContinue()) return;
      const id = request.instruction.id;
      await this.status(id, request.origin?.agentId);
      if (!canContinue()) return;
      const current = this.findRequest(id);
      if (!current || terminal(current.receipt?.state)) continue;

      const receipt = await this.exchange(current, canContinue);
      if (receipt) {
        const parsed = HostInstructionReceiptSchema.safeParse(receipt);
        if (!parsed.success || parsed.data.id !== id) continue;
        const confirmed = parsed.data;
        await this.writer.readSettled(() => {
          const saved = this.findRequest(id);
          if (!saved || terminal(saved.receipt?.state)) return;
          confirmed.reply = saved.receipt?.reply ?? confirmed.reply;
          const cancellationPending =
            saved.cancellationPending &&
            !terminal(confirmed.state) &&
            confirmed.state !== "running";
          if (
            saved.receipt?.id === confirmed.id &&
            saved.receipt.state === confirmed.state &&
            saved.receipt.reply === confirmed.reply &&
            saved.cancellationPending === cancellationPending
          ) {
            return;
          }
          return this.update(id, { receipt: confirmed, cancellationPending });
        });
      }
    }
  }

  private async exchange(request: OutgoingInstruction, canContinue: () => boolean) {
    const { registrationId, instruction } = request;
    if (!request.attempted && !request.receipt && !request.cancellationPending) {
      await this.update(instruction.id, { attempted: true });
    }

    if (!canContinue()) return null;
    try {
      if (request.cancellationPending) {
        return await this.transport.cancel(registrationId, instruction);
      }
      if (request.receipt || this.now() >= instruction.expiresAt) {
        return await this.transport.status(registrationId, instruction.id, instruction.expiresAt);
      }
      return await this.transport.submit(registrationId, instruction);
    } catch {
      // A thrown exchange leaves admission uncertain. Retry this ID without holding up later requests.
      return null;
    }
  }

  private findRequest(id: string) {
    return this.requests.find((entry) => entry.instruction.id === id);
  }

  private async update(id: string, changes: Partial<OutgoingInstruction>): Promise<void> {
    await this.commit(
      this.requests.map((entry) =>
        entry.instruction.id === id ? { ...entry, ...changes } : entry,
      ),
    );
  }

  private async commit(requests: OutgoingInstruction[]): Promise<void> {
    const { active, archived } = this.archive.partition(requests);
    this.requests = active;
    await this.writer.persist(
      active,
      archived.length ? () => this.archive.save(archived) : undefined,
    );
  }
}
