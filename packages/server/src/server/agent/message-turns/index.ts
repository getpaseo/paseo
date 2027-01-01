import type { AgentMessageWaitResult } from "@getpaseo/protocol/messages";
import type { Logger } from "pino";
import type { DaemonDatabase, SchemaModule, WriteSql } from "../../database/index.js";
import type { MessageReceipts } from "../../message-receipts/index.js";
import type { AgentManager } from "../agent-manager.js";
import type { AgentMessageDelivery } from "../agent-messages/delivery.js";
import { projectedMessageIds } from "../agent-messages/index.js";
import {
  isTurnTerminalEvent,
  type AgentTimelineItem,
  type TurnTerminalEvent,
} from "../agent-sdk-types.js";
import { limitAgentTimelineText } from "../agent-timeline-content.js";

export const agentMessageTurnsSchema: SchemaModule = {
  name: "agent_message_turns",
  migrations: [
    {
      up: (sql) =>
        sql.exec(
          "CREATE TABLE agent_message_turns (" +
            "agent_id TEXT NOT NULL, message_id_json TEXT NOT NULL, turn_id TEXT, " +
            "shared INTEGER NOT NULL DEFAULT 0, status TEXT NOT NULL, " +
            "reply_seq_start INTEGER, error TEXT, " +
            "PRIMARY KEY (agent_id, message_id_json)); " +
            "CREATE INDEX agent_message_turns_turn ON agent_message_turns (agent_id, turn_id);",
        ),
    },
  ],
};

type StoredStatus = Extract<
  AgentMessageWaitResult["status"],
  "running" | "completed" | "failed" | "canceled" | "unknown"
>;
interface Row {
  turnId: string | null;
  shared: number;
  status: StoredStatus;
  replySeqStart: number | null;
  error: string | null;
}
type Binding = Pick<Row, "turnId" | "status" | "error"> & { sharedTurn?: boolean };

const TERMINAL_STATUS = {
  turn_completed: "completed",
  turn_failed: "failed",
  turn_canceled: "canceled",
} as const;

const RESULT_DEFAULTS = {
  turnId: null,
  reply: null,
  sharedTurn: false,
  permission: null,
  error: null,
} as const;

function messageWaitResult(
  agentId: string,
  messageId: string,
  status: AgentMessageWaitResult["status"],
  error: string | null = null,
): AgentMessageWaitResult {
  return { ...RESULT_DEFAULTS, agentId, messageId, status, error };
}

export class MessageTurns {
  private readonly listeners = new Set<(agentId: string) => void>();

  constructor(
    private readonly database: DaemonDatabase,
    private readonly logger: Logger,
  ) {
    // A resumed turn is a new turn, even when it runs in the same provider session.
    database.write((sql) => {
      sql.run("UPDATE agent_message_turns SET status = 'unknown' WHERE status = 'running'");
    });
  }

  get(agentId: string, messageId: string): Row | undefined {
    return this.database.read((sql) =>
      sql.get<Row>(
        "SELECT turn_id AS turnId, shared, status, reply_seq_start AS replySeqStart, error " +
          "FROM agent_message_turns WHERE agent_id = ? AND message_id_json = ?",
        agentId,
        JSON.stringify(messageId),
      ),
    );
  }

  bindSubmittedPrompt(
    agentId: string,
    clientMessageId: string,
    items: readonly AgentTimelineItem[],
    options: {
      turnId?: string;
      steered?: boolean;
      rejection?: { status: "failed" | "canceled"; error: string | null };
    } = {},
  ): void {
    const ids = [...new Set([clientMessageId, ...items.flatMap(projectedMessageIds)])];
    const turnId = options.turnId ?? null;
    const outcome: Pick<Binding, "status" | "error"> =
      options.rejection ??
      (turnId === null
        ? { status: "unknown", error: "Out-of-band command outcomes are not tracked" }
        : { status: "running", error: null });
    this.bind(agentId, ids, {
      turnId,
      ...outcome,
      sharedTurn: options.steered === true || ids.length > 1,
    });
  }

  bind(agentId: string, ids: readonly string[], binding: Binding): void {
    const { turnId, status, error, sharedTurn = false } = binding;
    this.write(agentId, (sql) => {
      if (sharedTurn && turnId !== null) {
        sql.run(
          "UPDATE agent_message_turns SET shared = 1 WHERE agent_id = ? AND turn_id = ? AND shared = 0",
          agentId,
          turnId,
        );
      }
      for (const id of ids) {
        sql.run(
          "INSERT INTO agent_message_turns " +
            "(agent_id, message_id_json, turn_id, shared, status, error) " +
            "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET " +
            "turn_id = excluded.turn_id, shared = excluded.shared, status = excluded.status, " +
            "reply_seq_start = NULL, error = excluded.error",
          agentId,
          JSON.stringify(id),
          turnId,
          Number(sharedTurn),
          status,
          error,
        );
      }
    });
  }

  async settle(
    agentId: string,
    turnId: string,
    event: TurnTerminalEvent,
    {
      readReply,
      getHistorySaveError,
    }: {
      readReply: () => Promise<{ seqStart: number } | null>;
      getHistorySaveError: () => string | undefined;
    },
  ): Promise<void> {
    const where = "WHERE agent_id = ? AND turn_id = ? AND status = 'running'";
    let replySeqStart: number | null = null;
    let replyLookupFailed = false;
    if (event.type === "turn_completed") {
      try {
        const bound = this.database.read((sql) =>
          sql.get("SELECT 1 FROM agent_message_turns " + where + " LIMIT 1", agentId, turnId),
        );
        if (!bound) return;
        replySeqStart = (await readReply())?.seqStart ?? null;
      } catch (err) {
        this.logger.warn({ err, agentId, turnId }, "Failed to read the reply for a message turn");
        replyLookupFailed = true;
      }
    }
    // The timeline flush can report a write failure while the reply lookup is pending.
    const historySaveError = event.type === "turn_completed" ? getHistorySaveError() : undefined;
    if (replyLookupFailed && !historySaveError) return;
    const status = historySaveError ? "unknown" : TERMINAL_STATUS[event.type];
    const error = event.type === "turn_failed" ? event.error : (historySaveError ?? null);
    this.write(agentId, (sql) => {
      sql.run(
        "UPDATE agent_message_turns SET status = ?, reply_seq_start = ?, error = ? " + where,
        status,
        historySaveError ? null : replySeqStart,
        error,
        agentId,
        turnId,
      );
    });
  }

  markUnknown(agentId: string): void {
    this.write(agentId, (sql) => {
      sql.run(
        "UPDATE agent_message_turns SET status = 'unknown' WHERE agent_id = ? AND status = 'running'",
        agentId,
      );
    });
  }

  deleteAgent(agentId: string): void {
    this.write(agentId, (sql) => {
      sql.run("DELETE FROM agent_message_turns WHERE agent_id = ?", agentId);
    });
  }

  subscribe(listener: (agentId: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private write(agentId: string, fn: (sql: WriteSql) => void): void {
    try {
      this.database.write(fn);
    } catch (err) {
      this.logger.warn({ err, agentId }, "Failed to write a message turn record");
      return;
    }
    for (const listener of this.listeners) listener(agentId);
  }
}

interface WaitInput {
  agentId: string;
  messageId: string;
  timeoutMs: number;
  signal: AbortSignal;
  manager: Pick<
    AgentManager,
    "subscribe" | "hasInFlightRun" | "getMessageTurnPermission" | "readAssistantReply"
  >;
  turns: MessageTurns;
  queue: Pick<AgentMessageDelivery, "messageWaitState" | "onChange">;
  receipts: Pick<MessageReceipts, "inspect">;
}

interface WaitState {
  result: AgentMessageWaitResult;
  waiting?: boolean;
  sending?: Promise<void>;
  replySeqStart?: number;
}

function readWaitState({
  agentId,
  messageId,
  manager,
  turns,
  queue,
  receipts,
}: WaitInput): WaitState {
  const result = (status: AgentMessageWaitResult["status"], error?: string) =>
    messageWaitResult(agentId, messageId, status, error);
  const delivery = queue.messageWaitState(agentId, messageId);
  if (delivery === "held") {
    return { result: result("queued", "Message is held until another prompt is sent") };
  }
  if (delivery === "queued") return { result: result("queued"), waiting: true };

  let row = turns.get(agentId, messageId);
  if (row?.status === "running" && !manager.hasInFlightRun(agentId)) {
    row = turns.get(agentId, messageId);
    if (row?.status === "running") row = { ...row, status: "unknown" };
  }
  if (row?.status !== "running") {
    const { sending, received } = receipts.inspect(agentId, messageId);
    // A dispatch can leave a failed record before queuing the message again, or have
    // an older record under the same ID until the new turn binds.
    if (delivery === "dispatching" || sending) {
      return { result: result("running"), waiting: true, sending };
    }
    if (!row) return { result: result(received ? "unknown" : "not_found") };
  }

  const current = {
    ...result(row.status),
    turnId: row.turnId,
    sharedTurn: row.shared === 1,
    error: row.error,
  };
  if (row.status === "running") {
    const permission = row.turnId && manager.getMessageTurnPermission(agentId, row.turnId);
    return permission
      ? { result: { ...current, status: "permission", permission } }
      : { result: current, waiting: true };
  }
  return {
    result: current,
    replySeqStart: row.replySeqStart ?? undefined,
  };
}

export async function waitForMessageTurn(input: WaitInput): Promise<AgentMessageWaitResult> {
  const { agentId, signal, manager, turns, queue } = input;
  let changed = false;
  let wake: (() => void) | undefined;
  const notify = () => {
    changed = true;
    wake?.();
  };
  const notifyAgent = (id: string) => {
    if (id === agentId) notify();
  };
  const unsubscribeQueue = queue.onChange(notifyAgent);
  const unsubscribeTurns = turns.subscribe(notifyAgent);
  const unsubscribeAgent = manager.subscribe(
    (event) => {
      if (
        event.type === "agent_state" ||
        event.type === "agent_removed" ||
        (event.type === "agent_stream" && isTurnTerminalEvent(event.event))
      )
        notify();
    },
    { agentId, replayState: false },
  );
  signal.addEventListener("abort", notify);
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    notify();
  }, input.timeoutMs);
  let observedSend: Promise<void> | undefined;

  try {
    for (;;) {
      signal.throwIfAborted();
      const { result, waiting, sending, replySeqStart } = readWaitState(input);
      if (replySeqStart !== undefined && result.turnId !== null) {
        const reply = await manager.readAssistantReply(agentId, result.turnId, replySeqStart);
        return reply === null
          ? { ...result, error: "The reply was removed from the timeline" }
          : { ...result, reply: limitAgentTimelineText(reply.text) };
      }
      if (!waiting || expired) return result;
      if (sending && sending !== observedSend) {
        observedSend = sending;
        void sending.then(notify, notify);
      }
      if (!changed) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
      wake = undefined;
      changed = false;
    }
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", notify);
    unsubscribeAgent();
    unsubscribeTurns();
    unsubscribeQueue();
  }
}
