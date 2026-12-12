import { expect, test } from "vitest";
import { DAEMON_UV_THREADPOOL_SIZE, withDaemonThreadpoolSize } from "./daemon-threadpool.js";

test("the daemon worker gets a larger libuv pool by default", () => {
  expect(withDaemonThreadpoolSize({ PATH: "/bin" })).toEqual({
    PATH: "/bin",
    UV_THREADPOOL_SIZE: DAEMON_UV_THREADPOOL_SIZE,
  });
});

test("an explicit libuv pool size is kept", () => {
  expect(withDaemonThreadpoolSize({ UV_THREADPOOL_SIZE: "8" }).UV_THREADPOOL_SIZE).toBe("8");
});
