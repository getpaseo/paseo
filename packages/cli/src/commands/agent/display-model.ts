import type { AgentSnapshotPayload } from "@getpaseo/protocol/messages";

export function resolveDisplayModel({
  runtimeInfo,
  model,
}: Pick<AgentSnapshotPayload, "runtimeInfo" | "model">): string | null {
  const runtimeModel = runtimeInfo?.model?.trim();
  if (runtimeModel) return runtimeModel;

  // Older saved configurations used "default" to defer to the provider.
  const savedModel = model?.trim();
  return savedModel && savedModel.toLowerCase() !== "default" ? savedModel : null;
}
