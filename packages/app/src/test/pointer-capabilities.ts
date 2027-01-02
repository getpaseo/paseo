import {
  createPointerCapabilitiesSource,
  type PointerCapabilitiesSource,
} from "@/hooks/pointer-capabilities";

class FakeMediaQueryList {
  private readonly listeners = new Set<() => void>();

  constructor(
    readonly media: string,
    public matches: boolean,
  ) {}

  addEventListener(_type: "change", listener: () => void) {
    this.listeners.add(listener);
  }

  removeEventListener(_type: "change", listener: () => void) {
    this.listeners.delete(listener);
  }

  setMatches(matches: boolean) {
    this.matches = matches;
    for (const listener of this.listeners) listener();
  }
}

export interface ControllablePointerSource {
  source: PointerCapabilitiesSource;
  setPointerMode: (mode: "pointer" | "touch") => void;
}

/** Simulates live switches between fine-pointer desktop and coarse touch media queries. */
export function createControllablePointerSource(): ControllablePointerSource {
  const fine = new FakeMediaQueryList("(hover: hover) and (pointer: fine)", true);
  const anyFine = new FakeMediaQueryList("(any-hover: hover) and (any-pointer: fine)", true);
  const anyCoarse = new FakeMediaQueryList("(any-pointer: coarse)", false);
  const primaryCoarse = new FakeMediaQueryList("(pointer: coarse)", false);
  const queries = [fine, anyFine, anyCoarse, primaryCoarse];
  const findQuery = (query: string) =>
    queries.find((entry) => entry.media === query) as unknown as MediaQueryList;
  const source = createPointerCapabilitiesSource(findQuery);

  return {
    source,
    setPointerMode(mode: "pointer" | "touch") {
      const isTouch = mode === "touch";
      fine.setMatches(!isTouch);
      anyFine.setMatches(!isTouch);
      anyCoarse.setMatches(isTouch);
      primaryCoarse.setMatches(isTouch);
    },
  };
}
