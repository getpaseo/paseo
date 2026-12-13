import type { WorkspaceLabelDefinition } from "@getpaseo/protocol/workspace-labels";
import { workspaceLabelKey } from "@getpaseo/protocol/workspace-labels";

export interface HostLabelCatalog {
  serverId: string;
  labels: readonly WorkspaceLabelDefinition[];
}

const serverIdCollator = new Intl.Collator();
const labelNameCollator = new Intl.Collator(undefined, { sensitivity: "base" });

function compareLabelNames(
  left: WorkspaceLabelDefinition,
  right: WorkspaceLabelDefinition,
): number {
  if (left.name === right.name) return 0;
  return labelNameCollator.compare(left.name, right.name);
}

export function mergeWorkspaceLabelCatalogs(input: {
  catalogs: readonly HostLabelCatalog[];
  targetServerId?: string;
}): WorkspaceLabelDefinition[] {
  if (input.catalogs.length === 0) return [];

  const ordered =
    input.catalogs.length === 1
      ? input.catalogs
      : [...input.catalogs].sort((left, right) => {
          if (left.serverId === input.targetServerId) return -1;
          if (right.serverId === input.targetServerId) return 1;
          if (left.serverId === right.serverId) return 0;
          return serverIdCollator.compare(left.serverId, right.serverId);
        });

  const seen = new Set<string>();
  const result: WorkspaceLabelDefinition[] = [];
  for (const catalog of ordered) {
    for (const label of catalog.labels) {
      const key = workspaceLabelKey(label.name);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(label);
      }
    }
  }

  if (result.length > 1) {
    result.sort(compareLabelNames);
  }
  return result;
}
