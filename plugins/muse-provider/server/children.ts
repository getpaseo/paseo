import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { MspConnection, type Notification } from "./connection.js";
import { Timeline, subagentOutcome } from "./timeline.js";
import {
  childSessionSchema,
  pageSchema,
  itemNotificationSchema,
  notificationSchema,
  deltaSchema,
  type WireItem,
} from "./wire.js";

// Match the existing silence-recovery cadence, including after the parent becomes idle.
const READ_RETRY_MS = 2 * 60 * 1000;

interface Child {
  timeline: Timeline;
  cursor: string | undefined;
  ended: boolean;
  reading: Promise<void> | undefined;
  retry: ReturnType<typeof setTimeout> | undefined;
}
export class Children {
  private readonly children = new Map<string, Child>();
  private stopped = false;
  constructor(
    private readonly host: MspConnection,
    private readonly parentId: string,
    private readonly cwd: string,
    private readonly emit: (event: ProviderEvent) => void,
    private readonly subsessions: boolean,
  ) {}

  async update(item: WireItem): Promise<void> {
    if (
      !item.childSessionId ||
      !(
        item.kind === "subagent" ||
        item.kind === "workflow" ||
        item.tool === "workflow" ||
        item.tool.startsWith("subagent_")
      )
    )
      return;
    // Emitting a child session.opened with parentSessionId is only valid when the
    // parent session negotiated the session.subsession capability; the daemon
    // fails the provider connection otherwise.
    if (!this.subsessions) return;
    const id = item.childSessionId;
    if (!this.children.has(id)) await this.open(id, item);
    await this.read(id);
    this.end(id, item);
  }
  // A child's transcript is a projection: Muse 1.4.7 can refuse to read a subagent's view right
  // after creating it, and that must not fail the parent. A child whose session/read fails still
  // opens, without its title and workspace, so a later item update or refresh() can read it: the
  // item may be the child's last revision, which a replay would not deliver again.
  private async open(id: string, item: WireItem): Promise<void> {
    let session;
    try {
      ({ session } = await this.host.request(
        "session/read",
        { sessionId: id },
        childSessionSchema,
      ));
    } catch (error) {
      this.readFailed(id, error);
    }
    this.emit({
      type: "session.opened",
      sessionId: id,
      parentSessionId: this.parentId,
      toolCallId: item.callId ?? item.itemId,
      capabilities: [],
      restoration: "parent",
      cwd: session?.workspaceRoot ?? this.cwd,
      title: session?.title,
    });
    this.children.set(id, {
      timeline: new Timeline(this.host, id, id, this.emit),
      cursor: undefined,
      ended: false,
      reading: undefined,
      retry: undefined,
    });
  }
  // A failed final read must recover even after the parent finishes and stops its silence timer.
  // Each update reads fresh history after any older read, with serialized cursor advancement.
  private async read(id: string): Promise<void> {
    const child = this.children.get(id);
    if (!child) return;
    while (child.reading) await child.reading;
    if (this.stopped || this.children.get(id) !== child) return;
    clearTimeout(child.retry);
    child.retry = undefined;
    child.reading = this.page(id)
      .catch((error: unknown) => {
        this.readFailed(id, error);
        if (!this.stopped && this.children.get(id) === child)
          child.retry = setTimeout(() => {
            void this.read(id);
          }, READ_RETRY_MS);
      })
      .finally(() => {
        child.reading = undefined;
      });
    return child.reading;
  }
  private readFailed(id: string, error: unknown): void {
    process.stderr.write(
      `Muse child ${id} view read failed: ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
  // Muse sends no turn events for a child, so the parent's item is the only record that it finished.
  // A subagent_* tool call completes when the spawn is accepted, so only subagent and workflow items count.
  private end(id: string, item: WireItem): void {
    const child = this.children.get(id)!;
    const outcome =
      item.kind === "subagent" || item.kind === "workflow" ? subagentOutcome(item) : undefined;
    if (!outcome || child.ended) return;
    child.ended = true;
    this.emit({
      type: "session.turn",
      sessionId: id,
      turnId: item.itemId,
      state: outcome,
      ...(outcome === "failed"
        ? { error: { message: item.result?.errorKind ?? "Muse subagent failed" } }
        : {}),
    });
  }
  async notify(id: string, event: Notification): Promise<void> {
    const child = this.children.get(id);
    if (!child) return;
    if (["item/started", "item/updated", "item/completed"].includes(event.method)) {
      const { item } = itemNotificationSchema.parse(event.params);
      await child.timeline.fold(item);
    } else if (event.method === "item/delta") child.timeline.delta(deltaSchema.parse(event.params));
  }
  async refresh(): Promise<void> {
    for (const id of this.children.keys()) await this.read(id);
  }
  private async page(id: string): Promise<void> {
    const child = this.children.get(id)!;
    let next: string | null;
    do {
      const page = await this.host.request(
        "view/page",
        { sessionId: id, cursor: child.cursor, limit: 1000, direction: "forward" },
        pageSchema,
      );
      for (const event of page.events) {
        await this.notify(id, event);
        const envelope = notificationSchema.parse(event.params);
        if (envelope.viewCursor) child.cursor = envelope.viewCursor;
      }
      next = page.nextCursor;
      if (next !== null) child.cursor = next;
    } while (next !== null);
  }
  stop(): void {
    this.stopped = true;
    for (const child of this.children.values()) {
      clearTimeout(child.retry);
      child.retry = undefined;
    }
  }
  close(): void {
    this.stop();
    for (const sessionId of this.children.keys()) this.emit({ type: "session.closed", sessionId });
    this.children.clear();
  }
}
