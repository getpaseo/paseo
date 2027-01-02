import type {
  ProviderInstallationUpdate,
  ProviderInstallationUpdateOutput,
  ProviderInstallationUpdateProgress,
} from "@getpaseo/protocol/messages";

/** Characters of update output the app keeps, matching what the daemon retains. */
export const PROVIDER_UPDATE_OUTPUT_LIMIT = 64 * 1024;

function findSuffixStart(
  entries: readonly ProviderInstallationUpdateOutput[],
  remaining: number,
): { start: number; remaining: number; hitLimit: boolean } {
  let left = remaining;
  let start = entries.length;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const len = entries[i]!.text.length;
    if (len > left) {
      return { start, remaining: left, hitLimit: true };
    }
    left -= len;
    start = i;
  }
  return { start, remaining: left, hitLimit: false };
}

function buildRetainedOutput(
  prevOutput: readonly ProviderInstallationUpdateOutput[],
  prevStart: number,
  incoming: readonly ProviderInstallationUpdateOutput[],
  incomingStart: number,
): ProviderInstallationUpdateOutput[] {
  if (prevStart === prevOutput.length) {
    return incoming.slice(incomingStart);
  }
  if (incomingStart === incoming.length) {
    return prevOutput.slice(prevStart);
  }
  const output = prevOutput.slice(prevStart);
  for (let i = incomingStart; i < incoming.length; i += 1) {
    output.push(incoming[i]!);
  }
  return output;
}

/**
 * Folds a progress message into the update it belongs to; a new operation starts empty. Output
 * beyond `outputLimit` characters drops oldest first and marks the update truncated, so a noisy
 * updater cannot grow the screen's memory while it stays open.
 */
export function applyProviderUpdateProgress(
  current: ProviderInstallationUpdate | null,
  progress: ProviderInstallationUpdateProgress,
  options: { outputLimit: number } = { outputLimit: PROVIDER_UPDATE_OUTPUT_LIMIT },
): ProviderInstallationUpdate {
  const previous = current?.operation.id === progress.operation.id ? current : null;
  const prevOutput = previous?.output ?? [];
  const incoming = progress.output;
  const limit = options.outputLimit;

  if (prevOutput.length === 0 && incoming.length === 0) {
    return {
      operation: progress.operation,
      output: [],
      ...(previous?.truncated ? { truncated: true } : {}),
    };
  }

  const last =
    incoming.length > 0 ? incoming[incoming.length - 1]! : prevOutput[prevOutput.length - 1]!;
  if (last.text.length > limit) {
    return {
      operation: progress.operation,
      output: [{ type: last.type, text: last.text.slice(-limit) }],
      truncated: true,
    };
  }

  const incomingSuffix = findSuffixStart(incoming, limit);
  const prevStart =
    incomingSuffix.hitLimit || prevOutput.length === 0
      ? prevOutput.length
      : findSuffixStart(prevOutput, incomingSuffix.remaining).start;

  const output = buildRetainedOutput(prevOutput, prevStart, incoming, incomingSuffix.start);
  const truncated = prevStart > 0 || incomingSuffix.start > 0 || (previous?.truncated ?? false);
  return { operation: progress.operation, output, ...(truncated ? { truncated: true } : {}) };
}
