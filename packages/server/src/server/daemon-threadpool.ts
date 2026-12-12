/**
 * libuv runs every async fs call, DNS lookup and large zlib job on one pool, four threads by
 * default. A saturated workspace filesystem (a bind mount under heavy writes) can hold all four in
 * uninterruptible I/O, and every other async fs call in the daemon then waits behind them. A larger
 * pool keeps unrelated work moving. libuv reads the size once, when the pool first starts, so the
 * supervisor sets it in the worker's environment. An explicit value is kept.
 */
export const DAEMON_UV_THREADPOOL_SIZE = "16";

export function withDaemonThreadpoolSize(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (env.UV_THREADPOOL_SIZE?.trim()) return env;
  return { ...env, UV_THREADPOOL_SIZE: DAEMON_UV_THREADPOOL_SIZE };
}
