import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { HostInstructionsCommand } from "@getpaseo/protocol/messages";

type PolicyClient = Pick<DaemonClient, "manageHostInstructions" | "getLastServerInfoMessage">;

export async function saveHostInstructionPolicy({
  source,
  destination,
  destinationId,
  command,
  existingPolicy,
}: {
  source: PolicyClient | null;
  destination: PolicyClient;
  destinationId: string;
  command: Extract<HostInstructionsCommand, { action: "set_policy" }>;
  existingPolicy: boolean;
}) {
  // A saved grant ID survives a relay move. Reinstall the current offer on an online sender.
  const recoverRegistration = Boolean(
    existingPolicy &&
    source?.getLastServerInfoMessage()?.features?.hostInstructionRegistrationRecovery &&
    destination.getLastServerInfoMessage()?.features?.hostInstructionRegistrationRecovery,
  );
  const { registration } = await destination.manageHostInstructions({
    ...command,
    recoverRegistration,
  });
  if (!registration) return;
  if (!source) throw new Error("Sending host disconnected during instruction setup");
  await source.manageHostInstructions({
    action: "register",
    destinationId,
    offer: registration.offer,
    token: registration.token,
  });
}
