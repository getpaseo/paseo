import { describe, expect, it } from "vitest";
import {
  DEFAULT_CLIENT_NOTIFICATION_FILTER,
  getNotificationPresenceGroupKey,
  isDefaultClientNotificationFilter,
  matchesClientNotificationFilter,
  normalizeClientNotificationFilter,
} from "./notification-filters.js";

describe("notification-filters", () => {
  it("normalizes invalid or missing input to the default filter", () => {
    expect(normalizeClientNotificationFilter()).toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);
    expect(normalizeClientNotificationFilter(null)).toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);
    expect(normalizeClientNotificationFilter([])).toEqual(DEFAULT_CLIENT_NOTIFICATION_FILTER);
    expect(isDefaultClientNotificationFilter(DEFAULT_CLIENT_NOTIFICATION_FILTER)).toBe(true);
  });

  it("canonicalizes and merges duplicate matchers for stable presence grouping", () => {
    const first = normalizeClientNotificationFilter({
      mode: "selected",
      matchers: [
        { key: "plugin.owner", path: ["id"], values: ["bob", "alice", "bob"] },
        { key: "plugin.team", values: ["infra"] },
      ],
      includeMissing: true,
    });
    const second = normalizeClientNotificationFilter({
      mode: "selected",
      matchers: [
        { key: "plugin.team", values: ["infra"] },
        { key: "plugin.owner", path: ["id"], values: ["alice"] },
        { key: "plugin.owner", path: ["id"], values: ["bob"] },
      ],
      includeMissing: true,
    });

    expect(first).toEqual(second);
    expect(getNotificationPresenceGroupKey(first)).toBe(getNotificationPresenceGroupKey(second));
    expect(getNotificationPresenceGroupKey(DEFAULT_CLIENT_NOTIFICATION_FILTER)).toBe("default");
  });

  it("evaluates workspace metadata first, falls back to agent metadata, and handles missing values", () => {
    const filter = normalizeClientNotificationFilter({
      mode: "selected",
      matchers: [{ key: "plugin.owner", path: ["id"], values: ["alice"] }],
      includeMissing: false,
    });

    expect(
      matchesClientNotificationFilter(filter, {
        hasEntityScope: false,
      }),
    ).toBe(true);

    expect(
      matchesClientNotificationFilter(filter, {
        hasEntityScope: true,
        workspaceMetadata: { "plugin.owner": { id: "alice" } },
        agentMetadata: { "plugin.owner": { id: "bob" } },
      }),
    ).toBe(true);

    expect(
      matchesClientNotificationFilter(filter, {
        hasEntityScope: true,
        workspaceMetadata: { "plugin.owner": { id: "bob" } },
        agentMetadata: { "plugin.owner": { id: "alice" } },
      }),
    ).toBe(false);

    expect(
      matchesClientNotificationFilter(filter, {
        hasEntityScope: true,
        workspaceMetadata: {},
        agentMetadata: { "plugin.owner": { id: "alice" } },
      }),
    ).toBe(true);

    expect(
      matchesClientNotificationFilter(filter, {
        hasEntityScope: true,
        workspaceMetadata: {},
        agentMetadata: {},
      }),
    ).toBe(false);

    const withMissing = normalizeClientNotificationFilter({
      ...filter,
      includeMissing: true,
    });
    expect(
      matchesClientNotificationFilter(withMissing, {
        hasEntityScope: true,
        workspaceMetadata: {},
        agentMetadata: {},
      }),
    ).toBe(true);
    expect(
      matchesClientNotificationFilter(withMissing, {
        hasEntityScope: true,
        workspaceMetadata: { "plugin.owner": { id: "bob" } },
      }),
    ).toBe(false);
  });
});
