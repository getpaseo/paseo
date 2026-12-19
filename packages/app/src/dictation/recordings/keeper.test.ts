import { describe, expect, it } from "vitest";
import { DictationRecordingKeeper } from "./keeper";
import type { DictationRecordingStore } from "./store";
import type { DictationRecordingOutcome } from "./types";

class FakeStore implements Pick<DictationRecordingStore, "save" | "setOutcome"> {
  saves: string[] = [];
  outcomes: Array<{ id: string; outcome: DictationRecordingOutcome }> = [];
  failNextSaves = 0;

  async save({ id }: { id: string; createdAt: number; segments: string[] }) {
    if (this.failNextSaves > 0) {
      this.failNextSaves -= 1;
      throw new Error("disk full");
    }
    this.saves.push(id);
  }

  async setOutcome(id: string, outcome: DictationRecordingOutcome) {
    this.outcomes.push({ id, outcome });
  }
}

function createKeeper(store: FakeStore) {
  let nextId = 0;
  const failures: string[] = [];
  const keeper = new DictationRecordingKeeper({
    store,
    createId: () => `rec-${++nextId}`,
    now: () => 1,
    onSaveFailed: (error) => failures.push(error instanceof Error ? error.message : "?"),
  });
  return { keeper, failures };
}

describe("DictationRecordingKeeper", () => {
  it("saves a recording once and records each outcome on the same entry", async () => {
    const store = new FakeStore();
    const { keeper } = createKeeper(store);

    keeper.keep(["pcm"]);
    keeper.keep(["pcm"]);
    await keeper.recordOutcome({ kind: "failed", error: "offline" });
    await keeper.recordOutcome({ kind: "transcribed", text: "hello" });

    expect(store.saves).toEqual(["rec-1"]);
    expect(store.outcomes.map(({ id }) => id)).toEqual(["rec-1", "rec-1"]);
  });

  it("reports a failed save and saves again on the next attempt", async () => {
    const store = new FakeStore();
    store.failNextSaves = 1;
    const { keeper, failures } = createKeeper(store);

    keeper.keep(["pcm"]);
    await keeper.recordOutcome({ kind: "failed", error: "offline" });
    expect(failures).toEqual(["disk full"]);
    expect(store.outcomes).toEqual([]);

    keeper.keep(["pcm"]);
    await keeper.recordOutcome({ kind: "transcribed", text: "hello" });
    expect(store.saves).toEqual(["rec-2"]);
    expect(store.outcomes).toEqual([
      { id: "rec-2", outcome: { kind: "transcribed", text: "hello" } },
    ]);
  });

  it("does not save a recording without audio, and starts over after forget", async () => {
    const store = new FakeStore();
    const { keeper } = createKeeper(store);

    keeper.keep([]);
    keeper.keep(["first"]);
    keeper.forget();
    keeper.keep(["second"]);
    await keeper.recordOutcome({ kind: "pending" });

    expect(store.saves).toEqual(["rec-1", "rec-2"]);
    expect(store.outcomes.map(({ id }) => id)).toEqual(["rec-2"]);
  });
});
