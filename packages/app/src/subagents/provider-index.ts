import type { ProviderSubagentDescriptorPayload } from "@getpaseo/protocol/messages";

type DescriptorBucket = ReadonlyMap<string, ProviderSubagentDescriptorPayload>;
export type ProviderDescriptors = ReadonlyMap<string, DescriptorBucket>;

export function getProviderSubagentDescriptor(
  descriptors: ProviderDescriptors,
  key: string,
): ProviderSubagentDescriptorPayload | undefined {
  const separator = key.indexOf("\0", key.indexOf("\0") + 1);
  return descriptors.get(key.slice(0, separator + 1))?.get(key);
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
  prefix: string,
  key: string,
  descriptor?: ProviderSubagentDescriptorPayload,
): ProviderDescriptors {
  const previous = descriptors.get(prefix);
  if (previous?.get(key) === descriptor) return descriptors;
  const bucket = new Map(previous);
  if (descriptor) bucket.set(key, descriptor);
  else bucket.delete(key);
  return replaceProviderDescriptorBucket(descriptors, prefix, bucket);
}
