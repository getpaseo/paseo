import type { VoiceSpeakHandler } from "../../voice-types.js";

/**
 * Speak handlers per agent, one for each connection that has voice mode on for it. The newest one
 * speaks; when it leaves, the one before it takes over again.
 */
export class VoiceSpeakHandlers {
  private readonly byAgent = new Map<string, VoiceSpeakHandler[]>();

  register(agentId: string, handler: VoiceSpeakHandler): void {
    this.byAgent.set(agentId, [...(this.byAgent.get(agentId) ?? []), handler]);
  }

  /** Returns false while another connection still has voice mode on for the agent. */
  unregister(agentId: string, handler?: VoiceSpeakHandler): boolean {
    const rest = handler ? (this.byAgent.get(agentId) ?? []).filter((h) => h !== handler) : [];
    if (rest.length > 0) {
      this.byAgent.set(agentId, rest);
      return false;
    }
    this.byAgent.delete(agentId);
    return true;
  }

  get(agentId: string): VoiceSpeakHandler | null {
    return this.byAgent.get(agentId)?.at(-1) ?? null;
  }
}
