export interface NativeSplashPort {
  hide(): void;
  /** Runs the callback after the next frame, once the committed screen has been drawn. */
  afterNextFrame(callback: () => void): void;
  startTimer(callback: () => void, ms: number): void;
}

export interface NativeSplashController {
  /** Keeps the splash up until the returned release runs. Holds after the hide do nothing. */
  hold(): () => void;
}

/**
 * The splash hides once, after a frame passes with nothing holding it, or when the cap runs out.
 * The frame wait lets a screen that replaces a holding screen in the same commit take over.
 */
export function createNativeSplashController(
  port: NativeSplashPort,
  options: { capMs: number },
): NativeSplashController {
  let holds = 0;
  let hidden = false;
  let checkScheduled = false;

  const hide = () => {
    if (hidden) return;
    hidden = true;
    port.hide();
  };

  const hideIfReleased = () => {
    checkScheduled = false;
    if (holds === 0) hide();
  };

  port.startTimer(hide, options.capMs);

  return {
    hold() {
      if (hidden) return () => undefined;
      holds += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds -= 1;
        if (holds > 0 || hidden || checkScheduled) return;
        checkScheduled = true;
        port.afterNextFrame(hideIfReleased);
      };
    },
  };
}
