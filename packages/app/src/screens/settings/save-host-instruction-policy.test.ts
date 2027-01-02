import type { HostInstructionsCommand } from "@getpaseo/protocol/messages";
import { ServerInfoStatusPayloadSchema } from "@getpaseo/protocol/messages";
import { expect, it, vi } from "vitest";
import { saveHostInstructionPolicy, saveActivitySharing } from "./save-host-instruction-policy";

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
    features: { hostInstructionRegistrationRecovery: true, hostActivityActivation: true },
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

it.each(["grant_summary", "grant_summary_policy"] as const)(
  "does not rotate a saved %s until registration succeeds",
  async (action) => {
    const operations: string[] = [];
    const destination = {
      getLastServerInfoMessage: () =>
        ServerInfoStatusPayloadSchema.parse({
          status: "server_info",
          serverId: "receiver",
          features: { hostActivityActivation: true },
        }),
      manageHostInstructions: vi.fn(async (input: HostInstructionsCommand) => {
        operations.push(input.action);
        return {
          requestId: "test",
          registration: { id: "pending", offer: "offer", token: "token" },
        };
      }),
    };
    const source = {
      getLastServerInfoMessage,
      manageHostInstructions: vi.fn(async () => {
        operations.push("register");
        return { requestId: "registered" };
      }),
    };
    const input: Parameters<typeof saveActivitySharing>[0] = {
      source,
      destination,
      destinationId: "receiver",
      replacing: true,
      command:
        action === "grant_summary"
          ? { action, sourceId: "reader", workspaceId: "one" }
          : { action, sourceId: "reader", policy: { defaultAccess: "all", overrides: [] } },
    };
    source.manageHostInstructions.mockRejectedValueOnce(new Error("offline"));
    await expect(saveActivitySharing(input)).rejects.toThrow("offline");
    expect(destination.manageHostInstructions).toHaveBeenCalledWith({
      ...input.command,
      deferActivation: true,
    });
    expect(operations).toEqual([action]);
    operations.length = 0;
    await saveActivitySharing(input);
    expect(operations).toEqual([action, "register", "activate_summary"]);
  },
);
