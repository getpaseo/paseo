import { describe, expect, it, vi } from "vitest";
import type { ExternalProtocolStorage } from "@getpaseo/protocol/external-protocol-policy";
import { createMobileExternalProtocolRuntime } from "./internal/mobile-policy";

function createFakeStorage(initial: string[] = []): ExternalProtocolStorage & { data: string[] } {
  const store = {
    data: [...initial],
    async load() {
      return [...store.data];
    },
    async save(protocols: readonly string[]) {
      store.data = [...protocols];
    },
  };
  return store;
}

describe("mobile external protocol consent runtime", () => {
  it("queues a prompt, opens once without persisting, remembers alwaysAllow, and resets", async () => {
    const storage = createFakeStorage();
    const runtime = createMobileExternalProtocolRuntime(storage);

    // First custom scheme prompts; allow once.
    const first = runtime.policy.authorize("obsidian://open?vault=notes");
    await vi.waitFor(() => expect(runtime.prompts.getPending()).not.toBeNull());
    const pending1 = runtime.prompts.getPending()!;
    expect(pending1).toMatchObject({
      protocol: "obsidian:",
      url: "obsidian://open?vault=notes",
    });
    runtime.prompts.answer(pending1.id, { allowed: true, alwaysAllow: false });
    expect(await first).toBe(true);
    expect(await runtime.policy.listAllowedProtocols()).toEqual([]);

    // Second open for same scheme prompts again; approve with alwaysAllow.
    const second = runtime.policy.authorize("obsidian://open?vault=work");
    await vi.waitFor(() => expect(runtime.prompts.getPending()).not.toBeNull());
    const pending2 = runtime.prompts.getPending()!;
    runtime.prompts.answer(pending2.id, { allowed: true, alwaysAllow: true });
    expect(await second).toBe(true);
    expect(await runtime.policy.listAllowedProtocols()).toEqual(["obsidian:"]);
    expect(storage.data).toEqual(["obsidian:"]);

    // Third open reuses remembered approval without prompting.
    expect(await runtime.policy.authorize("obsidian://open?vault=more")).toBe(true);
    expect(runtime.prompts.getPending()).toBeNull();

    // Reset clears approvals so the next open prompts again.
    await runtime.policy.resetAllowedProtocols();
    expect(await runtime.policy.listAllowedProtocols()).toEqual([]);
    expect(storage.data).toEqual([]);

    const fourth = runtime.policy.authorize("obsidian://open?vault=after-reset");
    await vi.waitFor(() => expect(runtime.prompts.getPending()).not.toBeNull());
    runtime.prompts.answer(runtime.prompts.getPending()!.id, {
      allowed: false,
      alwaysAllow: false,
    });
    expect(await fourth).toBe(false);
  });

  it("refuses blocked and internal paseo:// URLs without creating a prompt", async () => {
    const runtime = createMobileExternalProtocolRuntime(createFakeStorage());

    expect(await runtime.policy.authorize("intent://scan")).toBe(false);
    expect(await runtime.policy.authorize("content://com.android.contacts/1")).toBe(false);
    expect(await runtime.policy.authorize("paseo://h/s1/agent/a1")).toBe(false);
    expect(await runtime.policy.authorize("paseo://pair#offer=abc")).toBe(false);
    expect(runtime.prompts.getPending()).toBeNull();
  });
});
