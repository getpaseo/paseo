import { describe, expect, it } from "vitest";
import { createManualAfterPaintScheduler } from "@/test/after-paint";
import { AfterPaintPublication } from "./after-paint-publication";

describe("AfterPaintPublication", () => {
  it("publishes the latest staged value once after paint", () => {
    const scheduler = createManualAfterPaintScheduler();
    const published: string[] = [];
    const publication = new AfterPaintPublication(
      (value: string) => published.push(value),
      scheduler,
    );

    publication.stage("a");
    publication.stage("ab");
    publication.stage("abc");

    expect(scheduler.scheduledCount()).toBe(1);
    expect(published).toEqual([]);
    scheduler.run();
    expect(published).toEqual(["abc"]);
  });

  it("flushes synchronously and cancels the scheduled publication", () => {
    const scheduler = createManualAfterPaintScheduler();
    const published: string[] = [];
    const publication = new AfterPaintPublication(
      (value: string) => published.push(value),
      scheduler,
    );

    publication.stage("draft");
    publication.flush();
    scheduler.run();

    expect(published).toEqual(["draft"]);
  });

  it("cancels pending text before a draft is cleared", () => {
    const scheduler = createManualAfterPaintScheduler();
    const published: string[] = [];
    const publication = new AfterPaintPublication(
      (value: string) => published.push(value),
      scheduler,
    );

    publication.stage("sent text");
    publication.cancel();
    scheduler.run();

    expect(published).toEqual([]);
  });
});
