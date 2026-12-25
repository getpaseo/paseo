import type { DictationRecordingStore } from "./store";
import type { DictationRecordingOutcome } from "./types";

/**
 * Keeps the recording being dictated in the device store: one entry per recording,
 * whose outcome follows each transcription attempt. A save that fails is reported
 * and forgotten, so the next attempt (a retry, or the failure handler) saves again.
 */
export class DictationRecordingKeeper {
  private current: { id: string; saved: Promise<boolean> } | null = null;

  constructor(
    private readonly deps: {
      store: Pick<DictationRecordingStore, "save" | "setOutcome">;
      createId: () => string;
      now: () => number;
      onSaveFailed: (error: unknown) => void;
    },
  ) {}

  /** Saves the recording unless a save of it already succeeded or is in flight. */
  keep(segments: string[]): void {
    if (this.current || segments.length === 0) {
      return;
    }
    const id = this.deps.createId();
    const entry: { id: string; saved: Promise<boolean> } = {
      id,
      saved: this.deps.store.save({ id, createdAt: this.deps.now(), segments }).then(
        () => true,
        (error: unknown) => {
          if (this.current === entry) {
            this.current = null;
          }
          this.deps.onSaveFailed(error);
          return false;
        },
      ),
    };
    this.current = entry;
  }

  /** Records an attempt's outcome on the saved entry; nothing happens if it was not saved. */
  async recordOutcome(outcome: DictationRecordingOutcome): Promise<void> {
    const entry = this.current;
    if (!entry || !(await entry.saved)) {
      return;
    }
    await this.deps.store.setOutcome(entry.id, outcome);
  }

  /** Starts over for a new recording. */
  forget(): void {
    this.current = null;
  }
}
