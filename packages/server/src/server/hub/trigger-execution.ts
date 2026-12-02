import { HubTriggerExecutionOwnerSchema } from "../agent/agent-owner.js";

export const HUB_TRIGGER_EXECUTION_ENV = "PASEO_HUB_TRIGGER_EXECUTION_V1";
export interface HubTriggerRelationship {
  daemonId: string;
  origin: string;
}

export function readHubTriggerExecution(
  wire: string | undefined,
  relationship?: HubTriggerRelationship,
) {
  if (!relationship || wire === undefined) return undefined;
  if (wire.length > 1024) throw new Error("Hub trigger execution identity is too large");
  const owner = HubTriggerExecutionOwnerSchema.parse({
    ...JSON.parse(wire),
    kind: "hub-trigger",
    hubOrigin: relationship.origin,
  });
  if (owner.daemonId !== relationship.daemonId) {
    throw new Error("Hub trigger execution targets a different daemon");
  }
  return owner;
}
