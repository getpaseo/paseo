import type { IntegrationRegistry, WorkflowIntegration } from "../index.js";

export function createIntegrationRegistry(
  integrations: readonly WorkflowIntegration[],
): IntegrationRegistry {
  const byId = new Map<string, WorkflowIntegration>();
  for (const integration of integrations) {
    if (byId.has(integration.id)) {
      throw new Error(`duplicate workflow integration id "${integration.id}"`);
    }
    byId.set(integration.id, integration);
  }
  return {
    get(id: string): WorkflowIntegration | undefined {
      return byId.get(id);
    },
    list(): readonly WorkflowIntegration[] {
      return [...byId.values()];
    },
  };
}
