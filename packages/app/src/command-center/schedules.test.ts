import { expect, it } from "vitest";
import { scheduleKeywords } from "./schedules";

it("keeps the previous Korean Schedules title searchable in Korean", () => {
  expect(scheduleKeywords("ko")).toContain("일정");
  expect(scheduleKeywords("en")).not.toContain("일정");
});
