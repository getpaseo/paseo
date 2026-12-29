import { describe, expect, it } from "vitest";

import { timelineItemForClient } from "./timeline-item-capabilities.js";

describe("timelineItemForClient", () => {
  it("keeps a cancelled compaction for capable clients", () => {
    const item = { type: "compaction", status: "cancelled", trigger: "auto" };
    expect(timelineItemForClient(item, true)).toBe(item);
  });

  it("downgrades a cancelled compaction to the legacy completed outcome", () => {
    expect(
      timelineItemForClient({ type: "compaction", status: "cancelled", trigger: "auto" }, false),
    ).toEqual({ type: "compaction", status: "completed", trigger: "auto" });
  });

  it("leaves other compaction statuses and item kinds untouched", () => {
    const loading = { type: "compaction", status: "loading", trigger: "auto" };
    expect(timelineItemForClient(loading, false)).toBe(loading);
    const completed = { type: "compaction", status: "completed", trigger: "auto" };
    expect(timelineItemForClient(completed, false)).toBe(completed);
    const notification = { type: "notification", status: "cancelled" };
    expect(timelineItemForClient(notification, false)).toBe(notification);
  });
});
