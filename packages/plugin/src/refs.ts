interface EntityRef<Kind extends string> {
  readonly kind: Kind;
  readonly key: string;
  readonly hostId: string;
  readonly id: string;
}

export interface WorkspaceRef extends EntityRef<"workspace"> {}
export interface AgentRef extends EntityRef<"agent"> {}
export interface ProjectRef extends EntityRef<"project"> {}
export interface TerminalRef extends EntityRef<"terminal"> {}
/** A subagent the provider runs itself. Its `id` is unique within `agent`; `key` is unique everywhere. */
export interface ProviderSubagentRef extends EntityRef<"providerSubagent"> {
  readonly agent: AgentRef;
}
