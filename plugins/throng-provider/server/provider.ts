import {
  readThrongAcpVerification,
  resolveBundledThrongAcpCommand,
  runAcpProvider,
  type AcpTransformer,
} from "@getpaseo/plugin/server/acp";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";

const verification: AcpTransformer = {
  turnEnd({ responseMeta }) {
    return throngTurnOutcome(responseMeta);
  },
};

export function throngTurnOutcome(responseMeta: unknown) {
  const verdict = readThrongAcpVerification(responseMeta);
  if (!verdict) {
    return {
      state: "failed",
      error: { message: "Throng did not return a valid verification verdict." },
    } as const;
  }
  if (
    verdict.outcome === "not_verified" ||
    verdict.outcome === "unchecked_change" ||
    verdict.outcome === "error"
  ) {
    return {
      state: "failed",
      error: {
        message: `Throng did not verify the change (${verdict.outcome.replaceAll("_", " ")}).`,
      },
    } as const;
  }
  return null;
}

export function createThrongProvider(): ProviderRegistration {
  const [command, ...args] = resolveBundledThrongAcpCommand();
  return runAcpProvider({
    id: "throng",
    label: "Throng",
    description: "Coding agent with independent verification before claiming completion",
    command: [command, ...args],
    transformers: [verification],
  });
}
