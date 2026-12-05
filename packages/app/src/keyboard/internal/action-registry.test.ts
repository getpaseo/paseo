import { describe, expect, it } from "vitest";
import {
  createActionRegistry,
  InvalidActionIdError,
  isValidNamespacedActionId,
} from "./action-registry";
import { createActionScopeStore } from "./action-scope-store";

describe("ActionRegistry", () => {
  it("validates namespaced action ids (<namespace>/<dot.name>)", () => {
    expect(isValidNamespacedActionId("paseo/workspace.new")).toBe(true);
    expect(isValidNamespacedActionId("my-plugin/inbox.triage.open")).toBe(true);
    expect(isValidNamespacedActionId("workspace.new")).toBe(false);
    expect(isValidNamespacedActionId("paseo/")).toBe(false);
    expect(isValidNamespacedActionId("/workspace.new")).toBe(false);
    expect(isValidNamespacedActionId("a/b/c")).toBe(false);

    const noopHandler = () => true;
    const registry = createActionRegistry({ scopeStore: createActionScopeStore() });
    expect(() => registry.registerAction({ id: "workspace.new", title: "Invalid" })).toThrowError(
      InvalidActionIdError,
    );
    expect(() => registry.registerHandler("workspace.new", noopHandler)).toThrowError(
      InvalidActionIdError,
    );
  });

  it("notifies subscribers on registration/cleanup and keeps cleanup token-safe", () => {
    const scopeStore = createActionScopeStore();
    const registry = createActionRegistry({ scopeStore });
    let notifications = 0;
    registry.subscribe(() => {
      notifications += 1;
    });

    const unregisterFirst = registry.registerAction({
      id: "paseo/command-center.toggle",
      title: "Toggle Command Center",
      run: () => true,
    });
    expect(notifications).toBe(1);
    expect(registry.getAction("paseo/command-center.toggle")?.title).toBe("Toggle Command Center");

    const unregisterReplacement = registry.registerAction({
      id: "paseo/command-center.toggle",
      title: "Toggle Command Center v2",
      run: () => true,
    });
    expect(notifications).toBe(2);

    // Cleaning up the superseded registration must not remove the replacement.
    unregisterFirst();
    unregisterFirst();
    expect(registry.getAction("paseo/command-center.toggle")?.title).toBe(
      "Toggle Command Center v2",
    );
    expect(notifications).toBe(2);

    unregisterReplacement();
    expect(registry.getAction("paseo/command-center.toggle")).toBeNull();
    expect(notifications).toBe(3);
  });

  it("orders mounted handlers by overlayDepth, priority, surface match, and latest mount", () => {
    const scopeStore = createActionScopeStore({ surfaceId: "pane-a" });
    const registry = createActionRegistry({ scopeStore });
    const calls: string[] = [];

    registry.registerAction({
      id: "paseo/item.open",
      title: "Open Item",
      run: () => {
        calls.push("action-run");
        return true;
      },
    });

    registry.registerHandler(
      "paseo/item.open",
      () => {
        calls.push("base-low");
        return false;
      },
      { priority: 10 },
    );

    registry.registerHandler(
      "paseo/item.open",
      () => {
        calls.push("base-high-other-surface");
        return false;
      },
      { priority: 50, surfaceId: "pane-b" },
    );

    registry.registerHandler(
      "paseo/item.open",
      () => {
        calls.push("base-high-active-surface");
        return false;
      },
      { priority: 50, surfaceId: "pane-a" },
    );

    registry.registerHandler(
      "paseo/item.open",
      () => {
        calls.push("base-high-plain-first");
        return false;
      },
      { priority: 50 },
    );

    registry.registerHandler(
      "paseo/item.open",
      () => {
        calls.push("base-high-plain-second");
        return false;
      },
      { priority: 50 },
    );

    registry.registerHandler(
      "paseo/item.open",
      () => {
        calls.push("overlay-top");
        return { handled: false };
      },
      { overlayDepth: 20, priority: 1 },
    );

    const handled = registry.dispatch("paseo/item.open");
    expect(handled).toBe(true);
    expect(calls).toEqual([
      "overlay-top",
      "base-high-active-surface",
      "base-high-plain-second",
      "base-high-plain-first",
      "base-low",
      "action-run",
    ]);
  });

  it("skips handlers with enabled: false (boolean or callback) and gates on action when", () => {
    const scopeStore = createActionScopeStore();
    const registry = createActionRegistry({ scopeStore });
    const calls: string[] = [];

    registry.registerAction({
      id: "inbox/thread.archive",
      title: "Archive Thread",
      when: { scope: "inbox/thread-list" },
      run: () => {
        calls.push("run");
      },
    });

    let dynamicEnabled = false;
    registry.registerHandler(
      "inbox/thread.archive",
      () => {
        calls.push("disabled-static");
        return true;
      },
      { enabled: false, priority: 300 },
    );
    registry.registerHandler(
      "inbox/thread.archive",
      () => {
        calls.push("dynamic");
        return true;
      },
      { enabled: () => dynamicEnabled, priority: 200 },
    );

    // Scope is inactive: action `when` blocks dispatch and canDispatch.
    expect(registry.canDispatch("inbox/thread.archive")).toBe(false);
    expect(registry.dispatch("inbox/thread.archive")).toBe(false);
    expect(calls).toEqual([]);

    // Scope active, dynamic handler disabled: falls through to `run`.
    const releaseScope = scopeStore.activate("inbox/thread-list");
    expect(registry.canDispatch("inbox/thread.archive")).toBe(true);
    expect(registry.dispatch("inbox/thread.archive")).toBe(true);
    expect(calls).toEqual(["run"]);

    // Dynamic handler enabled: intercepts before `run`.
    dynamicEnabled = true;
    expect(registry.dispatch("inbox/thread.archive")).toBe(true);
    expect(calls).toEqual(["run", "dynamic"]);

    releaseScope();
  });

  describe("multi-host dispatch semantics (D523)", () => {
    it("prefers active host, then preferred host, then sole/first online host for global actions", () => {
      const scopeStore = createActionScopeStore();
      let activeHostId: string | null = "host-a";
      let preferredHostId: string | null = "host-b";
      let onlineHostIds: string[] = ["host-a", "host-b", "host-c"];

      const registry = createActionRegistry({
        scopeStore,
        hosts: {
          getActiveHostId: () => activeHostId,
          getPreferredHostId: () => preferredHostId,
          getOnlineHostIds: () => onlineHostIds,
        },
      });

      const calls: string[] = [];
      registry.registerAction({
        id: "inbox/triage.open",
        title: "Open Triage",
        scope: "global",
        hostId: "host-a",
        run: () => {
          calls.push("host-a");
        },
      });
      registry.registerAction({
        id: "inbox/triage.open",
        title: "Open Triage",
        scope: "global",
        hostId: "host-b",
        run: () => {
          calls.push("host-b");
        },
      });
      registry.registerAction({
        id: "inbox/triage.open",
        title: "Open Triage",
        scope: "global",
        hostId: "host-c",
        run: () => {
          calls.push("host-c");
        },
      });

      // 1. Active host beats preferred host.
      expect(registry.dispatch("inbox/triage.open")).toBe(true);
      expect(calls).toEqual(["host-a"]);

      // 2. When active host is null (or has no definition), falls back to preferred host.
      activeHostId = null;
      expect(registry.dispatch("inbox/triage.open")).toBe(true);
      expect(calls).toEqual(["host-a", "host-b"]);

      // 3. When preferred host is offline, falls back to first online host.
      onlineHostIds = ["host-c", "host-a"];
      expect(registry.dispatch("inbox/triage.open")).toBe(true);
      expect(calls).toEqual(["host-a", "host-b", "host-c"]);

      // 4. Sole online host when no preferred host is set.
      preferredHostId = null;
      onlineHostIds = ["host-a"];
      expect(registry.dispatch("inbox/triage.open")).toBe(true);
      expect(calls).toEqual(["host-a", "host-b", "host-c", "host-a"]);

      // 5. All hosts offline: does not run.
      onlineHostIds = [];
      expect(registry.canDispatch("inbox/triage.open")).toBe(false);
      expect(registry.dispatch("inbox/triage.open")).toBe(false);
    });

    it("keeps workspace, agent, and mounted handlers active-host-only", () => {
      const scopeStore = createActionScopeStore();
      let activeHostId: string | null = "host-a";
      const registry = createActionRegistry({
        scopeStore,
        hosts: {
          getActiveHostId: () => activeHostId,
          getPreferredHostId: () => "host-b",
          getOnlineHostIds: () => ["host-a", "host-b"],
        },
      });

      const calls: string[] = [];
      registry.registerAction({
        id: "paseo/workspace.archive",
        title: "Archive Workspace",
        scope: "workspace",
        hostId: "host-b",
        run: () => {
          calls.push("ws-host-b");
        },
      });
      registry.registerAction({
        id: "paseo/agent.interrupt",
        title: "Interrupt Agent",
        scope: "agent",
        hostId: "host-b",
        run: () => {
          calls.push("agent-host-b");
        },
      });
      const mountedHostBHandler = () => {
        calls.push("mounted-host-b");
        return true;
      };
      registry.registerHandler("inbox/triage.open", mountedHostBHandler, { hostId: "host-b" });

      // Active host is host-a (and preferred is host-b): none of host-b's handlers/workspace/agent actions run.
      expect(registry.dispatch("paseo/workspace.archive")).toBe(false);
      expect(registry.dispatch("paseo/agent.interrupt")).toBe(false);
      expect(registry.dispatch("inbox/triage.open")).toBe(false);
      expect(calls).toEqual([]);

      // Switching active host to host-b allows all three.
      activeHostId = "host-b";
      expect(registry.dispatch("paseo/workspace.archive")).toBe(true);
      expect(registry.dispatch("paseo/agent.interrupt")).toBe(true);
      expect(registry.dispatch("inbox/triage.open")).toBe(true);
      expect(calls).toEqual(["ws-host-b", "agent-host-b", "mounted-host-b"]);

      // With no active host, workspace/agent actions do not fall back to preferred/online hosts.
      activeHostId = null;
      expect(registry.dispatch("paseo/workspace.archive")).toBe(false);
      expect(registry.dispatch("paseo/agent.interrupt")).toBe(false);
      expect(registry.dispatch("inbox/triage.open")).toBe(false);
    });

    it("enforces per-candidate scope even when another host registered the same action as global", () => {
      const scopeStore = createActionScopeStore();
      let activeHostId: string | null = "host-a";
      const registry = createActionRegistry({
        scopeStore,
        hosts: {
          getActiveHostId: () => activeHostId,
          getPreferredHostId: () => "host-b",
          getOnlineHostIds: () => ["host-a", "host-b"],
        },
      });

      const calls: string[] = [];
      registry.registerAction({
        id: "shared/mixed.action",
        title: "Mixed Scope Action",
        scope: "global",
        hostId: "host-a",
        run: () => {
          calls.push("host-a-declined");
          return false;
        },
      });
      registry.registerAction({
        id: "shared/mixed.action",
        title: "Mixed Scope Action",
        scope: "workspace",
        hostId: "host-b",
        run: () => {
          calls.push("host-b-workspace");
        },
      });

      // host-a (global) declines; host-b (workspace) must NOT execute while host-a is active.
      expect(registry.dispatch("shared/mixed.action")).toBe(false);
      expect(calls).toEqual(["host-a-declined"]);

      // When host-b becomes active, its workspace-scoped runner runs.
      activeHostId = "host-b";
      expect(registry.dispatch("shared/mixed.action")).toBe(true);
      expect(calls).toEqual(["host-a-declined", "host-b-workspace"]);
    });

    it("falls back to a global runner on another host even when the active host registered workspace scope", () => {
      const scopeStore = createActionScopeStore();
      let activeHostId: string | null = "host-a";
      const registry = createActionRegistry({
        scopeStore,
        hosts: {
          getActiveHostId: () => activeHostId,
          getPreferredHostId: () => null,
          getOnlineHostIds: () => ["host-a", "host-b"],
        },
      });

      const calls: string[] = [];
      // Register host-a workspace action WITHOUT run (and before host-b) as well as with declining run later.
      registry.registerAction({
        id: "shared/fallback.global",
        title: "Mixed Host Action",
        scope: "workspace",
        hostId: "host-a",
      });
      registry.registerAction({
        id: "shared/fallback.global",
        title: "Mixed Host Action",
        scope: "global",
        hostId: "host-b",
        run: () => {
          calls.push("host-b-global");
        },
      });

      expect(registry.canDispatch("shared/fallback.global")).toBe(true);
      expect(registry.dispatch("shared/fallback.global")).toBe(true);
      expect(calls).toEqual(["host-b-global"]);

      // Also when activeHostId is null (no active host), registration order on host-a must not block host-b.
      activeHostId = null;
      expect(registry.canDispatch("shared/fallback.global")).toBe(true);
      expect(registry.dispatch("shared/fallback.global")).toBe(true);
      expect(calls).toEqual(["host-b-global", "host-b-global"]);
    });

    it("claims synchronously on async runners and routes rejections to onError", async () => {
      const scopeStore = createActionScopeStore({ hostId: "host-a", surfaceId: "panel-1" });
      const recordedErrors: Array<{
        error: unknown;
        actionId: string;
        hostId: string | null;
        surfaceId: string | null;
      }> = [];
      const registry = createActionRegistry({
        scopeStore,
        onError: (error, context) => {
          recordedErrors.push({ error, ...context });
        },
      });

      const boom = new Error("async runner failure");
      let fallbackRan = false;

      registry.registerAction({
        id: "inbox/async.action",
        title: "Async Action",
        hostId: "host-a",
        run: async () => {
          await Promise.resolve();
          throw boom;
        },
      });
      registry.registerAction({
        id: "inbox/async.action",
        title: "Async Action Fallback",
        hostId: null,
        run: () => {
          fallbackRan = true;
        },
      });

      // Async runner claims synchronously and does not fall through.
      expect(registry.dispatch("inbox/async.action")).toBe(true);
      expect(fallbackRan).toBe(false);

      // Rejection is caught and forwarded to onError without an unhandled rejection.
      await Promise.resolve();
      await Promise.resolve();
      expect(recordedErrors).toEqual([
        {
          error: boom,
          actionId: "inbox/async.action",
          hostId: "host-a",
          surfaceId: "panel-1",
        },
      ]);
    });
  });
});
