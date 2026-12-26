// CommonJS so a child process can load it without making a libuv pool request.
const { execFileSync } = require("node:child_process");
const { closeSync, constants, openSync } = require("node:fs");
const { open, stat } = require("node:fs/promises");
const path = require("node:path");

// Whether a stat completes while `blocked` pool threads are stuck opening FIFOs in `dir`, which
// takes a pool larger than `blocked`. POSIX only.
async function statCompletesWithThreadsBlocked({ dir, blocked }) {
  const fifos = Array.from({ length: blocked }, (_, index) => path.join(dir, `fifo-${index}`));
  execFileSync("mkfifo", fifos);
  const readers = fifos.map((fifo) => open(fifo, "r"));
  let deadline;
  const completed = await Promise.race([
    stat(dir).then(() => true),
    new Promise((resolve) => {
      deadline = setTimeout(resolve, 10_000, false);
    }),
  ]);
  clearTimeout(deadline);
  // O_RDWR never blocks on a FIFO, so this releases readers that are still queued too.
  const writers = fifos.map((fifo) => openSync(fifo, constants.O_RDWR));
  await Promise.all((await Promise.all(readers)).map((reader) => reader.close()));
  for (const writer of writers) {
    closeSync(writer);
  }
  return completed;
}

module.exports = { statCompletesWithThreadsBlocked };
