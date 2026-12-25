import { describe, expect, it, vi } from "vitest";
import { setSharedPlaybackEngine, stopSharedPlayback } from "./shared-playback";

describe("shared playback", () => {
  it("stops the clip that is playing and clears the queue", () => {
    const engine = { stop: vi.fn(), clearQueue: vi.fn() };
    const detach = setSharedPlaybackEngine(engine);

    stopSharedPlayback();
    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(engine.clearQueue).toHaveBeenCalledTimes(1);

    detach();
    stopSharedPlayback();
    expect(engine.stop).toHaveBeenCalledTimes(1);
    expect(engine.clearQueue).toHaveBeenCalledTimes(1);
  });

  it("keeps the newest engine when an older owner detaches", () => {
    const first = { stop: vi.fn(), clearQueue: vi.fn() };
    const second = { stop: vi.fn(), clearQueue: vi.fn() };
    const detachFirst = setSharedPlaybackEngine(first);
    const detachSecond = setSharedPlaybackEngine(second);

    detachFirst();
    stopSharedPlayback();
    expect(first.stop).not.toHaveBeenCalled();
    expect(first.clearQueue).not.toHaveBeenCalled();
    expect(second.stop).toHaveBeenCalledTimes(1);
    expect(second.clearQueue).toHaveBeenCalledTimes(1);

    detachSecond();
  });
});
