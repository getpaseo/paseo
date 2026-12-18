// Occupy the isolated daemon's sole libuv worker without blocking JS timers or WebSockets.
const fs = require("node:fs");
const path = require("node:path");
const { isMainThread } = require("node:worker_threads");

if (isMainThread && /^daemon-worker\.(js|ts)$/.test(path.basename(process.argv[1] ?? ""))) {
  const pipe = process.env.E2E_STALL_PIPE;
  const wait = setInterval(() => {
    if (!fs.existsSync(pipe)) return;
    clearInterval(wait);
    const fd = fs.openSync(pipe, "r+");
    fs.read(fd, Buffer.alloc(1), 0, 1, null, () => fs.closeSync(fd));
    fs.renameSync(pipe, pipe + ".ready");
    const release = setInterval(() => {
      if (fs.existsSync(pipe + ".ready")) return;
      clearInterval(release);
      fs.writeSync(fd, "x");
    }, 20).unref();
  }, 20).unref();
}
