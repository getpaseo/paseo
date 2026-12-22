import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";

type DescriptorBucket = ReadonlyMap<string, ProviderSubagentDescriptorPayload>;
export type ProviderDescriptors = ReadonlyMap<string, DescriptorBucket>;

export function parentPrefix(serverId: string, parentAgentId: string): string {
  return `${serverId}\0${parentAgentId}\0`;
}

export function providerSubagentKey(
  serverId: string,
  parentAgentId: string,
  subagentId: string,
): string {
  return `${parentPrefix(serverId, parentAgentId)}${subagentId}`;
}

function parentPrefixFromKey(key: string): string {
  const separator = key.indexOf("\0", key.indexOf("\0") + 1);
  return key.slice(0, separator + 1);
}

export function getProviderSubagentDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
): ProviderSubagentDescriptorPayload | undefined {
  return descriptors.get(parentPrefixFromKey(key))?.get(key);
}

export function replaceProviderDescriptorBucket(
  descriptors: ProviderDescriptors,
  prefix: string,
  bucket: DescriptorBucket,
): ProviderDescriptors {
  const next = new Map(descriptors);
  if (bucket.size > 0) next.set(prefix, bucket);
  else next.delete(prefix);
  return next;
}

export function updateProviderDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
  descriptor: ProviderSubagentDescriptorPayload,
): ProviderDescriptors {
  return changeProviderDescriptor(descriptors, key, descriptor);
}

export function removeProviderDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
): ProviderDescriptors {
  return changeProviderDescriptor(descriptors, key, null);
}

function changeProviderDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
  descriptor: ProviderSubagentDescriptorPayload | null,
): ProviderDescriptors {
  const prefix = parentPrefixFromKey(key);
  const previous = descriptors.get(prefix);
  if ((previous?.get(key) ?? null) === descriptor) return descriptors;
  const bucket = new Map(previous);
  if (descriptor !== null) bucket.set(key, descriptor);
  else bucket.delete(key);
  return replaceProviderDescriptorBucket(descriptors, prefix, bucket);
}
