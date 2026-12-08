import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";

type DescriptorMap = ReadonlyMap<string, ProviderSubagentDescriptorPayload>;
const indexes = new WeakMap<DescriptorMap, Map<string, string[]>>();

export function providerSubagentKeysForParent(
  descriptors: DescriptorMap,
  parentPrefix: string,
): readonly string[] {
  const index = indexes.get(descriptors) ?? new Map<string, string[]>();
  const existing = index.get(parentPrefix);
  if (existing) return existing;

  const keys: string[] = [];
  for (const key of descriptors.keys()) {
    if (key.startsWith(parentPrefix)) keys.push(key);
  }
  index.set(parentPrefix, keys);
  indexes.set(descriptors, index);
  return keys;
}

/** Only the affected parent's membership needs to be rebuilt after a change. */
export function inheritProviderSubagentIndex(
  previous: DescriptorMap,
  next: DescriptorMap,
  changedParent?: string,
): void {
  const index = indexes.get(previous);
  if (!index) return;
  if (changedParent !== undefined) {
    const remaining = new Map(index);
    remaining.delete(changedParent);
    indexes.set(next, remaining);
  } else {
    indexes.set(next, index);
  }
}
