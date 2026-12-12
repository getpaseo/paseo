import type { AgentStreamEvent, AgentTimelineItem } from "../agent-sdk-types.js";

type BackgroundWork = Extract<AgentStreamEvent, { type: "background_work" }>;

// COMPAT(antigravityScheduledActivity): added in v0.21, remove when agy reports
// autonomous turn boundaries. ACP v1 can stream work after session/prompt ends
// without a new prompt or a matching end_turn.
export class AntigravityActivity {
  private timer?: ReturnType<typeof setTimeout>;
  private readonly tools = new Set<string>();

  constructor(private readonly emit: (event: BackgroundWork) => void) {}

  observe(item: AgentTimelineItem): void {
    if (item.type === "tool_call") {
      // A recurring schedule can stay in progress between runs. A late result
      // from an earlier prompt also says nothing about a new run.
      if (item.name === "schedule") return;
      if (item.status === "running") this.tools.add(item.callId);
      else if (!this.tools.delete(item.callId)) return;
    } else if (item.type !== "reasoning" && !(item.type === "assistant_message" && this.timer)) {
      return;
    }

    // Allow time for the next model step and longer for a running command.
    // Even a lost tool result must eventually release the indicator.
    const quiet = item.type === "assistant_message" ? 30_000 : 90_000;
    const delay = this.tools.size ? 300_000 : quiet;
    const first = !this.timer;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.clear(), delay).unref();
    if (first) {
      this.emit({
        type: "background_work",
        provider: "antigravity",
        items: [{ id: "antigravity-wake", kind: "other", description: "Antigravity" }],
      });
    }
  }

  clear(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.tools.clear();
    this.emit({ type: "background_work", provider: "antigravity", items: null });
  }
}
