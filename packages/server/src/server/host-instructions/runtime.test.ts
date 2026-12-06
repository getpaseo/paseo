import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { AgentManager } from "../agent/agent-manager.js";
import { AgentStorage } from "../agent/agent-storage.js";
import { generateLocalPairingOffer } from "../pairing-offer.js";
import { FileBackedWorkspaceRegistry } from "../workspace-registry.js";
import { HostInstructionsRuntime } from "./runtime.js";

it("waits for registration persistence before reporting or using the credential", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "paseo-instruction-registration-"));
  const paseoHome = path.join(root, "source");
  const logger = createTestLogger();
  const agentStorage = new AgentStorage(path.join(paseoHome, "agents"), logger);
  const options = {
    paseoHome,
    serverId: "source",
    logger,
    agentManager: new AgentManager({ clients: {}, registry: agentStorage, logger }),
    agentStorage,
    workspaceRegistry: new FileBackedWorkspaceRegistry(
      path.join(paseoHome, "workspaces.json"),
      logger,
    ),
    relay: () => ({
      enabled: false,
      endpoint: "",
      publicEndpoint: "",
      useTls: false,
      publicUseTls: false,
    }),
  };
  let runtime: HostInstructionsRuntime | undefined;
  try {
    const { url } = await generateLocalPairingOffer({
      paseoHome: path.join(root, "destination"),
      relayRequireProtectedSecurity: true,
      includeQr: false,
    });
    if (!url) throw new Error("Expected a protected pairing offer");
    const id = randomUUID();
    const destinationId = "destination";
    const register = {
      action: "register" as const,
      destinationId,
      offer: url,
      token: `${id}.${randomBytes(32).toString("base64url")}`,
    };
    const lookup = { action: "has_registration" as const, destinationId, id };
    runtime = await HostInstructionsRuntime.open(options);
    const stagedPath = path.join(paseoHome, "host-instructions", "registrations.json");
    const submission = {
      destinationId,
      agentId: "agent",
      prompt: "Run the local check",
      workspaceId: "workspace",
    };
    // A directory at the destination prevents the atomic credential write from completing.
    await mkdir(stagedPath, { recursive: true });
    const calls = await Promise.allSettled([
      runtime.manage(lookup),
      runtime.submit(submission),
      runtime.manage(register),
    ]);
    expect(calls.map((result) => result.status)).toEqual(["rejected", "rejected", "rejected"]);

    await rm(stagedPath, { recursive: true });
    await runtime.close();
    runtime = await HostInstructionsRuntime.open(options);
    expect(await runtime.manage(lookup)).toEqual({ hasRegistration: false });
    expect(runtime.outbox.pendingRegistrations()).toEqual([]);
    await runtime.manage(register);
    expect(await runtime.manage(lookup)).toEqual({ hasRegistration: true });
    expect(await runtime.submit(submission)).toMatchObject({ state: "waiting_for_host" });
  } finally {
    await runtime?.close();
    await rm(root, { recursive: true, force: true });
  }
});
