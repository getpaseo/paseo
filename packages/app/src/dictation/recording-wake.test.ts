import { expect, it } from "vitest";
import { createDeferred } from "@/test-utils/deferred";
import { createRecordingWake } from "./recording-wake";

function setup(firstActivation?: Promise<void>) {
  const requested: string[] = [];
  const released: string[] = [];
  const acquire = createRecordingWake({
    async activate(tag) {
      requested.push(tag);
      if (requested.length === 1) {
        await firstActivation;
      }
    },
    async deactivate(tag) {
      released.push(tag);
    },
  });
  return { requested, released, acquire };
}

it("releases only the earlier recording when its activation finishes late", async () => {
  const pending = createDeferred();
  const { requested, released, acquire } = setup(pending.promise);
  const releaseFirst = acquire();
  const cleanup = releaseFirst();
  const releaseSecond = acquire();
  expect(requested).toHaveLength(2);
  expect(requested[0]).not.toBe(requested[1]);
  expect(released).toEqual([]);
  pending.resolve();
  await cleanup;
  expect(released).toEqual([requested[0]]);
  await releaseSecond();
  expect(released).toEqual(requested);
});

it("requests nothing while idle and releases the acquired tag on stop", async () => {
  const { requested, released, acquire } = setup();
  expect(requested).toEqual([]);
  const release = acquire();
  expect(requested).toHaveLength(1);
  expect(released).toEqual([]);
  await release();
  expect(released).toEqual(requested);
});

it("skips release when activation fails", async () => {
  const pending = createDeferred();
  const { requested, released, acquire } = setup(pending.promise);
  const release = acquire();
  pending.reject(new Error("unsupported"));
  await release();
  expect(requested).toHaveLength(1);
  expect(released).toEqual([]);
});
