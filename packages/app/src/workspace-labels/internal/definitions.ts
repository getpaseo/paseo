import {
  workspaceLabelKey,
  type WorkspaceLabelDefinition,
} from "@getpaseo/protocol/workspace-labels";

const EMPTY_LABEL_DEFINITIONS: readonly WorkspaceLabelDefinition[] = [];
const catalogIndexes = new WeakMap<
  readonly WorkspaceLabelDefinition[],
  ReadonlyMap<string, WorkspaceLabelDefinition>
>();

export function resolveWorkspaceLabelDefinitions(
  catalog: readonly WorkspaceLabelDefinition[] | undefined,
  names: readonly string[] | undefined,
): readonly WorkspaceLabelDefinition[] {
  if (!names?.length || !catalog?.length) return EMPTY_LABEL_DEFINITIONS;

  let byKey = catalogIndexes.get(catalog);
  if (!byKey) {
    const index = new Map<string, WorkspaceLabelDefinition>();
    for (const label of catalog) index.set(workspaceLabelKey(label.name), label);
    catalogIndexes.set(catalog, index);
    byKey = index;
  }
  const result: WorkspaceLabelDefinition[] = [];
  for (const name of names) {
    const definition = byKey.get(workspaceLabelKey(name));
    if (definition) result.push(definition);
  }
  return result;
}
