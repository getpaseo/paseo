import type { OwnedSubscription } from "@getpaseo/client";

/** The `release` and `closed` of a fake subscription: teardown runs once, then `closed` settles. */
export function releasable(
  teardown: () => void = () => {},
): Pick<OwnedSubscription<unknown>, "release" | "closed"> {
  let settleClosed!: () => void;
  const closed = new Promise<void>((resolve) => {
    settleClosed = resolve;
  });
  let released = false;
  return {
    closed,
    async release() {
      if (released) return;
      released = true;
      teardown();
      settleClosed();
    },
  };
}
