import { describe, test, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SessionOutboundMessage } from "@getpaseo/protocol/messages";

import { createDaemonTestContext, type DaemonTestContext } from "../test-utils/index.js";

function tmpCwd(): string {
  return mkdtempSync(path.join(tmpdir(), "daemon-e2e-"));
}

describe("daemon E2E - permission flow: Claude", () => {
  let ctx: DaemonTestContext;
  let permissionResolutions: SessionOutboundMessage[];

  beforeEach(async () => {
    ctx = await createDaemonTestContext();
    permissionResolutions = [];
    const subscription = ctx.client.observeEvents(["agent_permission_resolved"]);
    subscription.subscribe({
      snapshot: () => {},
      update: (message) => permissionResolutions.push(message),
    });
    await subscription.ready;
  });

  afterEach(async () => {
    await ctx.cleanup();
  }, 60_000);

  test("approves permission and executes command", async () => {
    const cwd = tmpCwd();
    const filePath = path.join(cwd, "permission.txt");
    try {
      writeFileSync(filePath, "ok", "utf8");

      const agent = await ctx.client.createAgent({
        provider: "claude",
        cwd,
        title: "Claude Permission Test",
        modeId: "default",
      });

      await ctx.client.sendMessage(
        agent.id,
        "You must call the Bash command tool with the exact command `rm -f permission.txt`. After approval, run it and reply DONE.",
      );

      const permissionState = await ctx.client.waitForFinish(agent.id, 5_000);
      expect(permissionState.status).toBe("permission");
      expect(permissionState.final?.pendingPermissions?.length).toBeGreaterThan(0);
      const permission = permissionState.final!.pendingPermissions[0];

      await ctx.client.respondToPermission(agent.id, permission.id, { behavior: "allow" });

      const finalState = await ctx.client.waitForFinish(agent.id, 5_000);
      expect(finalState.status).toBe("idle");
      expect(existsSync(filePath)).toBe(false);

      await expect
        .poll(() => permissionResolutions)
        .toContainEqual({
          type: "agent_permission_resolved",
          payload: expect.objectContaining({
            agentId: agent.id,
            requestId: permission.id,
            resolution: expect.objectContaining({ behavior: "allow" }),
          }),
        });

      await ctx.client.deleteAgent(agent.id);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  test("denies permission and prevents execution", async () => {
    const cwd = tmpCwd();
    const filePath = path.join(cwd, "permission.txt");
    try {
      writeFileSync(filePath, "ok", "utf8");

      const agent = await ctx.client.createAgent({
        provider: "claude",
        cwd,
        title: "Claude Permission Deny Test",
        modeId: "default",
      });

      await ctx.client.sendMessage(
        agent.id,
        "You must call the Bash command tool with the exact command `rm -f permission.txt`. If approval is denied, reply DENIED and stop.",
      );

      const permissionState = await ctx.client.waitForFinish(agent.id, 5_000);
      expect(permissionState.status).toBe("permission");
      expect(permissionState.final?.pendingPermissions?.length).toBeGreaterThan(0);
      const permission = permissionState.final!.pendingPermissions[0];

      await ctx.client.respondToPermission(agent.id, permission.id, {
        behavior: "deny",
        message: "Not allowed.",
      });

      const finalState = await ctx.client.waitForFinish(agent.id, 5_000);
      expect(finalState.status).toBe("idle");
      expect(existsSync(filePath)).toBe(true);

      await expect
        .poll(() => permissionResolutions)
        .toContainEqual({
          type: "agent_permission_resolved",
          payload: expect.objectContaining({
            agentId: agent.id,
            requestId: permission.id,
            resolution: expect.objectContaining({ behavior: "deny" }),
          }),
        });

      await ctx.client.deleteAgent(agent.id);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
