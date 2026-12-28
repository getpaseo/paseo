import { create } from "zustand";

/**
 * A New workspace submission keeps running after the user leaves the screen, and the composer keeps
 * the submitted text until it finishes. Opening New workspace again shows that same text, so the
 * in-flight state belongs to the draft slot, not to the screen instance that started it.
 */
interface InFlightSubmissionsState {
  readonly slots: ReadonlySet<string>;
}

const useInFlightSubmissionsStore = create<InFlightSubmissionsState>(() => ({
  slots: new Set(),
}));
const submissionsBySlot = new Map<string, Promise<unknown>>();

function setSlot(slot: string, inFlight: boolean): void {
  const slots = new Set(useInFlightSubmissionsStore.getState().slots);
  if (inFlight) slots.add(slot);
  else slots.delete(slot);
  useInFlightSubmissionsStore.setState({ slots });
}

export function buildSubmissionSlot(input: { serverId: string; draftKey: string }): string {
  return JSON.stringify([input.serverId, input.draftKey]);
}

/** Runs `start` unless the slot already has a submission, in which case it joins that one. */
export function runSlotSubmission<T>(slot: string, start: () => Promise<T>): Promise<T> {
  const running = submissionsBySlot.get(slot);
  if (running) return running as Promise<T>;
  const submission = Promise.resolve().then(start);
  submissionsBySlot.set(slot, submission);
  setSlot(slot, true);
  const release = () => {
    submissionsBySlot.delete(slot);
    setSlot(slot, false);
  };
  submission.then(release, release);
  return submission;
}

export function isSlotSubmissionInFlight(slot: string): boolean {
  return useInFlightSubmissionsStore.getState().slots.has(slot);
}

export function useIsSlotSubmissionInFlight(slot: string): boolean {
  return useInFlightSubmissionsStore((state) => state.slots.has(slot));
}
