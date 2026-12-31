import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import type { CommandError } from "../../output/index.js";

export function resolvePermission(
  pending: AgentPermissionRequest[],
  id: string,
): AgentPermissionRequest {
  const exact = pending.find((request) => request.id === id);
  if (exact) return exact;

  const matches = pending.filter((request) => request.id.startsWith(id));
  if (matches.length === 1 && matches[0]) return matches[0];

  const ambiguous = matches.length > 1;
  throw {
    code: ambiguous ? "AMBIGUOUS_PERMISSION" : "PERMISSION_NOT_FOUND",
    message: ambiguous
      ? `Multiple permission requests match: ${id}`
      : `Permission request not found: ${id}`,
    details: `Available requests: ${pending.map((request) => request.id).join(", ")}`,
  } satisfies CommandError;
}
