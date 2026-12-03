import { describe, expect, it } from "vitest";
import {
  DEFAULT_NOTIFICATION_PREFERENCES,
  NotificationPreferencesSchema,
  type NotificationPreferences,
  isWorkspaceNotificationAllowed,
  matchesNotificationWorkspaceTarget,
  normalizeNotificationPreferences,
  shouldDeliverNotification,
} from "./notification-preferences.js";

describe("notification-preferences", () => {
  it("defines default preferences with master, permission, error, terminalNeedsInput, and plugins on, finished events off, and workspaces all", () => {
    expect(DEFAULT_NOTIFICATION_PREFERENCES).toEqual({
      enabled: true,
      events: {
        agentPermission: true,
        agentError: true,
        agentFinished: false,
        terminalNeedsInput: true,
        terminalFinished: false,
      },
      plugins: {
        enabled: true,
        muted: [],
      },
      workspaces: {
        mode: "all",
        allowed: [],
        muted: [],
      },
    });
    expect(NotificationPreferencesSchema.parse(DEFAULT_NOTIFICATION_PREFERENCES)).toEqual(
      DEFAULT_NOTIFICATION_PREFERENCES,
    );
  });

  it("normalizes undefined, partial, and malformed preference payloads to defaults", () => {
    expect(normalizeNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(normalizeNotificationPreferences(null)).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
    expect(normalizeNotificationPreferences("invalid")).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);

    const normalized = normalizeNotificationPreferences({
      enabled: false,
      events: {
        agentFinished: true,
        agentError: "not-a-bool",
      },
      plugins: {
        muted: ["  review-bot ", "review-bot", "", 42, "ci-watcher"],
      },
      workspaces: {
        mode: "future_mode",
        allowed: [
          { serverId: " srv-b ", workspaceId: " ws-2 " },
          { serverId: "srv-a", workspaceId: "ws-2" },
          { serverId: "srv-a", workspaceId: "ws-1" },
          { serverId: "srv-a", workspaceId: "ws-1" },
          { serverId: "", workspaceId: "ws-1" },
          { serverId: "srv-a", workspaceId: "   " },
          "bad-entry",
        ],
        muted: [
          { serverId: "srv-c", workspaceId: "ws-9" },
          { serverId: "srv-c", workspaceId: "ws-9" },
        ],
      },
    });

    expect(normalized).toEqual({
      enabled: false,
      events: {
        agentPermission: true,
        agentError: true,
        agentFinished: true,
        terminalNeedsInput: true,
        terminalFinished: false,
      },
      plugins: {
        enabled: true,
        muted: ["ci-watcher", "review-bot"],
      },
      workspaces: {
        mode: "all",
        allowed: [
          { serverId: "srv-a", workspaceId: "ws-1" },
          { serverId: "srv-a", workspaceId: "ws-2" },
          { serverId: "srv-b", workspaceId: "ws-2" },
        ],
        muted: [{ serverId: "srv-c", workspaceId: "ws-9" }],
      },
    });
  });

  it("canonicalizes plugins.muted and workspaces target order so reordered arrays normalize identically", () => {
    const a = normalizeNotificationPreferences({
      plugins: { muted: ["zeta", "alpha", "beta"] },
      workspaces: {
        mode: "only",
        allowed: [
          { serverId: "srv-b", workspaceId: "ws-1" },
          { serverId: "srv-a", workspaceId: "ws-2" },
          { serverId: "srv-a", workspaceId: "ws-1" },
        ],
      },
    });
    const b = normalizeNotificationPreferences({
      plugins: { muted: ["beta", "zeta", "alpha"] },
      workspaces: {
        mode: "only",
        allowed: [
          { serverId: "srv-a", workspaceId: "ws-1" },
          { serverId: "srv-b", workspaceId: "ws-1" },
          { serverId: "srv-a", workspaceId: "ws-2" },
        ],
      },
    });
    expect(a.plugins.muted).toEqual(["alpha", "beta", "zeta"]);
    expect(a.workspaces.allowed).toEqual([
      { serverId: "srv-a", workspaceId: "ws-1" },
      { serverId: "srv-a", workspaceId: "ws-2" },
      { serverId: "srv-b", workspaceId: "ws-1" },
    ]);
    expect(a).toEqual(b);
  });

  it("returns fresh cloned objects from normalizeNotificationPreferences so callers cannot mutate defaults", () => {
    const first = normalizeNotificationPreferences();
    first.events.agentFinished = true;
    first.plugins.muted.push("mutated-plugin");
    first.workspaces.allowed.push({ serverId: "srv-1", workspaceId: "ws-1" });
    first.workspaces.muted.push({ serverId: "srv-1", workspaceId: "ws-2" });

    expect(DEFAULT_NOTIFICATION_PREFERENCES.events.agentFinished).toBe(false);
    expect(DEFAULT_NOTIFICATION_PREFERENCES.plugins.muted).toEqual([]);
    expect(DEFAULT_NOTIFICATION_PREFERENCES.workspaces.allowed).toEqual([]);
    expect(DEFAULT_NOTIFICATION_PREFERENCES.workspaces.muted).toEqual([]);
    expect(normalizeNotificationPreferences()).toEqual(DEFAULT_NOTIFICATION_PREFERENCES);
  });

  it("delivers permission, error, terminal needs_input, and unmuted plugins under default preferences while blocking finished events", () => {
    const prefs = DEFAULT_NOTIFICATION_PREFERENCES;

    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "permission" })).toBe(true);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "error" })).toBe(true);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "finished" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "needs_input" })).toBe(
      true,
    );
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "finished" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "plugin", pluginId: "review-bot" })).toBe(true);
  });

  it("blocks every built-in event and every plugin when master enabled is false", () => {
    const prefs: NotificationPreferences = {
      enabled: false,
      events: {
        agentPermission: true,
        agentError: true,
        agentFinished: true,
        terminalNeedsInput: true,
        terminalFinished: true,
      },
      plugins: {
        enabled: true,
        muted: [],
      },
      workspaces: {
        mode: "all",
        allowed: [],
        muted: [],
      },
    };

    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "permission" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "error" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "finished" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "needs_input" })).toBe(
      false,
    );
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "finished" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "plugin", pluginId: "review-bot" })).toBe(
      false,
    );
  });

  it("allows unmuted plugins when master is on and all built-in events are turned off", () => {
    const prefs: NotificationPreferences = {
      enabled: true,
      events: {
        agentPermission: false,
        agentError: false,
        agentFinished: false,
        terminalNeedsInput: false,
        terminalFinished: false,
      },
      plugins: {
        enabled: true,
        muted: ["noisy-plugin"],
      },
      workspaces: {
        mode: "all",
        allowed: [],
        muted: [],
      },
    };

    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "permission" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "error" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "finished" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "needs_input" })).toBe(
      false,
    );
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "finished" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "plugin", pluginId: "review-bot" })).toBe(true);
    expect(shouldDeliverNotification(prefs, { kind: "plugin", pluginId: "noisy-plugin" })).toBe(
      false,
    );
  });

  it("blocks all plugins when plugins.enabled is false while still respecting built-in event toggles", () => {
    const prefs: NotificationPreferences = {
      enabled: true,
      events: {
        agentPermission: true,
        agentError: false,
        agentFinished: true,
        terminalNeedsInput: false,
        terminalFinished: true,
      },
      plugins: {
        enabled: false,
        muted: [],
      },
      workspaces: {
        mode: "all",
        allowed: [],
        muted: [],
      },
    };

    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "permission" })).toBe(true);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "error" })).toBe(false);
    expect(shouldDeliverNotification(prefs, { kind: "agent", reason: "finished" })).toBe(true);
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "needs_input" })).toBe(
      false,
    );
    expect(shouldDeliverNotification(prefs, { kind: "terminal", reason: "finished" })).toBe(true);
    expect(shouldDeliverNotification(prefs, { kind: "plugin", pluginId: "review-bot" })).toBe(
      false,
    );
  });

  it("matches workspace targets by exact serverId and workspaceId", () => {
    const list = [
      { serverId: "srv-1", workspaceId: "ws-orch" },
      { serverId: "srv-2", workspaceId: "ws-other" },
    ];

    expect(
      matchesNotificationWorkspaceTarget(list, { serverId: "srv-1", workspaceId: "ws-orch" }),
    ).toBe(true);
    expect(
      matchesNotificationWorkspaceTarget(list, { serverId: "srv-2", workspaceId: "ws-orch" }),
    ).toBe(false);
    expect(matchesNotificationWorkspaceTarget(list, { serverId: "srv-1" })).toBe(false);
    expect(matchesNotificationWorkspaceTarget(list, { workspaceId: "ws-orch" })).toBe(false);
  });

  it("filters agent, terminal, and plugin notifications in only mode across hosts and missing targets", () => {
    const prefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      events: {
        ...DEFAULT_NOTIFICATION_PREFERENCES.events,
        agentFinished: true,
        terminalFinished: true,
      },
      workspaces: {
        mode: "only",
        allowed: [{ serverId: "srv-1", workspaceId: "ws-orch" }],
        muted: [{ serverId: "srv-1", workspaceId: "ws-orch" }],
      },
    };

    expect(
      isWorkspaceNotificationAllowed(prefs, { serverId: "srv-1", workspaceId: "ws-orch" }),
    ).toBe(true);
    expect(
      isWorkspaceNotificationAllowed(prefs, { serverId: "srv-1", workspaceId: "ws-worker" }),
    ).toBe(false);
    expect(
      isWorkspaceNotificationAllowed(prefs, { serverId: "srv-2", workspaceId: "ws-orch" }),
    ).toBe(false);
    expect(isWorkspaceNotificationAllowed(prefs, { serverId: "srv-1" })).toBe(false);

    expect(
      shouldDeliverNotification(prefs, {
        kind: "agent",
        reason: "permission",
        serverId: "srv-1",
        workspaceId: "ws-orch",
      }),
    ).toBe(true);
    expect(
      shouldDeliverNotification(prefs, {
        kind: "agent",
        reason: "permission",
        serverId: "srv-1",
        workspaceId: "ws-worker",
      }),
    ).toBe(false);
    expect(
      shouldDeliverNotification(prefs, {
        kind: "terminal",
        reason: "needs_input",
        serverId: "srv-2",
        workspaceId: "ws-orch",
      }),
    ).toBe(false);
    expect(
      shouldDeliverNotification(prefs, {
        kind: "plugin",
        pluginId: "review-bot",
        serverId: "srv-1",
        workspaceId: "ws-orch",
      }),
    ).toBe(true);
    expect(
      shouldDeliverNotification(prefs, {
        kind: "plugin",
        pluginId: "review-bot",
        serverId: "srv-1",
      }),
    ).toBe(false);
  });

  it("suppresses muted workspaces in except mode while allowing other workspaces and untargeted notifications", () => {
    const prefs: NotificationPreferences = {
      ...DEFAULT_NOTIFICATION_PREFERENCES,
      workspaces: {
        mode: "except",
        allowed: [],
        muted: [{ serverId: "srv-1", workspaceId: "ws-worker" }],
      },
    };

    expect(
      isWorkspaceNotificationAllowed(prefs, { serverId: "srv-1", workspaceId: "ws-worker" }),
    ).toBe(false);
    expect(
      isWorkspaceNotificationAllowed(prefs, { serverId: "srv-1", workspaceId: "ws-orch" }),
    ).toBe(true);
    expect(
      isWorkspaceNotificationAllowed(prefs, { serverId: "srv-2", workspaceId: "ws-worker" }),
    ).toBe(true);
    expect(isWorkspaceNotificationAllowed(prefs, { serverId: "srv-1" })).toBe(true);

    expect(
      shouldDeliverNotification(prefs, {
        kind: "agent",
        reason: "permission",
        serverId: "srv-1",
        workspaceId: "ws-worker",
      }),
    ).toBe(false);
    expect(
      shouldDeliverNotification(prefs, {
        kind: "agent",
        reason: "permission",
        serverId: "srv-1",
        workspaceId: "ws-orch",
      }),
    ).toBe(true);
    expect(
      shouldDeliverNotification(prefs, {
        kind: "plugin",
        pluginId: "review-bot",
        serverId: "srv-1",
      }),
    ).toBe(true);
  });
});
