import type {
  AgentRef,
  ProjectRef,
  ProviderSubagentRef,
  TerminalRef,
  WorkspaceRef,
} from "../refs.js";

/** Owned by the app session, shared by every plugin installation. */
export function createEntityRefs() {
  function intern<Kind extends string>(kind: Kind) {
    const references = new Map<
      string,
      Readonly<{ kind: Kind; key: string; hostId: string; id: string }>
    >();
    return function reference(hostId: string, id: string) {
      const key = JSON.stringify([hostId, id]);
      let ref = references.get(key);
      if (!ref) {
        ref = Object.freeze({ kind, key, hostId, id });
        references.set(key, ref);
      }
      return ref;
    };
  }
  const agent = intern("agent") satisfies (hostId: string, id: string) => AgentRef;
  const providerSubagents = new Map<string, ProviderSubagentRef>();
  return {
    workspace: intern("workspace") satisfies (hostId: string, id: string) => WorkspaceRef,
    agent,
    project: intern("project") satisfies (hostId: string, id: string) => ProjectRef,
    terminal: intern("terminal") satisfies (hostId: string, id: string) => TerminalRef,
    providerSubagent(hostId: string, agentId: string, id: string): ProviderSubagentRef {
      // Providers choose subagent ids, so one is only unique within its agent.
      const key = JSON.stringify([hostId, agentId, id]);
      let ref = providerSubagents.get(key);
      if (!ref) {
        ref = Object.freeze({
          kind: "providerSubagent",
          key,
          hostId,
          id,
          agent: agent(hostId, agentId),
        });
        providerSubagents.set(key, ref);
      }
      return ref;
    },
  };
}
