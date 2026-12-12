import type { HostInstructionsCommand } from "@getpaseo/protocol/messages";
import { ServerInfoStatusPayloadSchema } from "@getpaseo/protocol/messages";
import { expect, it, vi } from "vitest";
import { saveHostInstructionPolicy } from "./save-host-instruction-policy";

const command = {
  action: "set_policy",
  sourceId: "sender",
  policy: "ask",
  workspaceOverrides: [{ workspaceId: "local", policy: "blocked" }],
} satisfies HostInstructionsCommand;

const getLastServerInfoMessage = () =>
  ServerInfoStatusPayloadSchema.parse({
    status: "server_info",
    serverId: "host",
    features: { hostInstructionRegistrationRecovery: true },
  });

it("replaces the sender's installed offer when the receiver moves relay endpoints", async () => {
  let installedOffer = "old relay offer";
  const registration = { id: "existing-grant", offer: "current relay offer", token: "test-token" };
  const destination = {
    getLastServerInfoMessage,
    manageHostInstructions: vi.fn(async (input: HostInstructionsCommand) => ({
      requestId: "saved",
      registration:
        input.action === "set_policy" && input.recoverRegistration ? registration : undefined,
    })),
  };
  const source = {
    getLastServerInfoMessage,
    manageHostInstructions: vi.fn(async (input: HostInstructionsCommand) => {
      if (input.action === "register") installedOffer = input.offer;
      return { requestId: "installed", hasRegistration: true };
    }),
  };
  await saveHostInstructionPolicy({
    source,
    destination,
    destinationId: "receiver",
    command,
    existingPolicy: true,
  });
  expect(installedOffer).toBe(registration.offer);
  expect(source.manageHostInstructions).toHaveBeenCalledExactlyOnceWith({
    action: "register",
    destinationId: "receiver",
    offer: registration.offer,
    token: registration.token,
  });
});

it("saves the receiver's policy and workspace overrides while the sender is offline", async () => {
  const destination = {
    getLastServerInfoMessage,
    manageHostInstructions: vi.fn(async () => ({ requestId: "saved" })),
  };
  await saveHostInstructionPolicy({
    source: null,
    destination,
    destinationId: "receiver",
    command,
    existingPolicy: true,
  });
  expect(destination.manageHostInstructions).toHaveBeenCalledExactlyOnceWith({
    ...command,
    recoverRegistration: false,
  });
});
