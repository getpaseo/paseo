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
const Outgoing = z.object({
  registrationId: z.string().min(1).max(256),
  instruction: HostInstructionSchema,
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
      isTerminal: (entry) => terminal(entry.receipt?.state),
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

  async submit(registrationId: string, input: Pick<HostInstruction, "target" | "prompt">) {
    const request = Outgoing.parse({
      registrationId,
      instruction: {
        ...input,
        id: randomUUID(),
        expiresAt: this.now() + HOST_INSTRUCTION_TTL_MS,
      },
      attempted: false,
      cancellationPending: false,
    });
    await this.commit([...this.requests, request]);
    return this.status(request.instruction.id);
  }

  async status(id: string) {
    return this.writer.readWithFallback({
      read: () => this.findRequest(id),
      load: () => this.archive.read(id),
      withValue: async (request) => {
        if (!request) throw new Error("Outgoing instruction does not exist");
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

  async cancel(id: string) {
    const status = await this.status(id);
    const request = this.findRequest(id);
    if (!request || terminal(request.receipt?.state) || request.receipt?.state === "running")
      return status;
    if (request.attempted) {
      await this.update(id, { cancellationPending: true });
    } else {
      await this.update(id, { receipt: { id, state: "cancelled" } });
    }
    return this.status(id);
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
      await this.status(id);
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
