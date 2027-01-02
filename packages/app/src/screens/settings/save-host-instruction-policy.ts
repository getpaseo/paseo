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

export async function saveActivitySharing({
  source,
  destination,
  destinationId,
  command,
  replacing,
}: {
  source: PolicyClient;
  destination: PolicyClient;
  destinationId: string;
  command: Extract<HostInstructionsCommand, { action: "grant_summary" | "grant_summary_policy" }>;
  replacing: boolean;
}) {
  const deferActivation =
    destination.getLastServerInfoMessage()?.features?.hostActivityActivation === true;
  // COMPAT(hostActivityActivation): older owners immediately rotate credentials.
  // Only first-time setup is safe there.
  const stagedReader = source.getLastServerInfoMessage()?.features?.hostActivityActivation === true;
  if (replacing && (!deferActivation || !stagedReader))
    throw new Error("Update both activity sharing hosts");
  const { registration } = await destination.manageHostInstructions({
    ...command,
    deferActivation,
  });
  if (!registration) throw new Error("Activity summary grant unavailable");
  try {
    await source.manageHostInstructions({
      action: "register",
      destinationId,
      ...(command.action === "grant_summary_policy"
        ? { summaryPolicy: true as const }
        : { workspaceId: command.workspaceId }),
      activitySummary: true,
      pendingSummary: deferActivation && stagedReader ? true : undefined,
      offer: registration.offer,
      token: registration.token,
    });
  } catch (error) {
    // Deferred grants have no authority and expire automatically. Never roll
    // back an active policy on an ambiguous response from the owner.
    if (!deferActivation)
      await destination.manageHostInstructions({ action: "revoke_summary", id: registration.id });
    throw error;
  }
  if (deferActivation)
    await destination.manageHostInstructions({ action: "activate_summary", id: registration.id });
}
