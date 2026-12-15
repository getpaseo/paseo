import type { PluginAgentWork } from "@getpaseo/plugin/server";

export interface AgentWorkScope {
  set(workId: string, work: PluginAgentWork | null): void;
  close(): void;
}

/** One scope per process, so a late exit cannot release a replacement's work. */
export class PluginWork {
  private readonly counts = new Map<string, { pending: number; needs_input: number }>();

  constructor(private readonly changed: (agentId: string) => void) {}

  pending(agentId: string): number {
    return this.counts.get(agentId)?.pending ?? 0;
  }

  needsInput(agentId: string): boolean {
    return (this.counts.get(agentId)?.needs_input ?? 0) > 0;
  }

  private adjust(work: PluginAgentWork, delta: number): void {
    const counts = this.counts.get(work.agentId) ?? { pending: 0, needs_input: 0 };
    counts[work.state] += delta;
    if (counts.pending || counts.needs_input) this.counts.set(work.agentId, counts);
    else this.counts.delete(work.agentId);
  }

  open(): AgentWorkScope {
    const items = new Map<string, PluginAgentWork>();
    let closed = false;
    return {
      set: (id, work) => {
        if (closed) return;
        const old = items.get(id);
        if (old?.agentId === work?.agentId && old?.state === work?.state) return;
        if (old) this.adjust(old, -1);
        if (work) {
          this.adjust(work, 1);
          items.set(id, work);
        } else items.delete(id);
        // Notify after replacement so subscribers never observe a transient zero.
        if (old && old.agentId !== work?.agentId) this.changed(old.agentId);
        if (work) this.changed(work.agentId);
      },
      close: () => {
        if (closed) return;
        closed = true;
        const affected = new Set<string>();
        for (const work of items.values()) {
          this.adjust(work, -1);
          affected.add(work.agentId);
        }
        items.clear();
        for (const id of affected) this.changed(id);
      },
    };
  }
}
