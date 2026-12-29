export type DrawDistanceStage = "initial" | "idle" | "scroll";

interface InitialDrawDistanceFrames {
  requestFrame(callback: () => void): number;
  cancelFrame(id: number): void;
}

export interface InitialDrawDistanceOptions {
  initialStage?: DrawDistanceStage;
}

export function createInitialDrawDistanceExpansion(
  frames: InitialDrawDistanceFrames,
  onStageChange: (stage: DrawDistanceStage) => void,
  options?: InitialDrawDistanceOptions,
) {
  let frame: number | null = null;
  let eligible = false;
  let scrolling = false;
  let stage: DrawDistanceStage = options?.initialStage ?? "initial";

  function cancel() {
    if (frame === null) return;
    frames.cancelFrame(frame);
    frame = null;
  }

  function setStage(next: DrawDistanceStage) {
    if (stage === next) return;
    stage = next;
    onStageChange(next);
  }

  function scheduleIfIdle() {
    if (!eligible || scrolling || stage !== "initial" || frame !== null) return;
    frame = frames.requestFrame(() => {
      frame = frames.requestFrame(() => {
        frame = null;
        setStage("idle");
      });
    });
  }

  return {
    schedule() {
      eligible = true;
      if (scrolling) {
        cancel();
        setStage("scroll");
      } else {
        scheduleIfIdle();
      }
      return () => {
        eligible = false;
        cancel();
      };
    },
    collapse() {
      eligible = false;
      cancel();
      setStage("initial");
    },
    beginScroll() {
      scrolling = true;
      cancel();
      if (eligible) {
        setStage("scroll");
      }
    },
    endScroll() {
      scrolling = false;
      scheduleIfIdle();
    },
  };
}
