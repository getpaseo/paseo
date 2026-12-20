/**
 * Splits MSP output on "\n" only. `node:readline` also ends lines at U+2028 and U+2029, which JSON
 * allows unescaped inside strings, so it cut frames quoting either character in two.
 */
export function readLines(
  input: NodeJS.ReadableStream,
  onLine: (line: string) => void,
): { close(): void } {
  // Decoding in the stream keeps a multibyte character whole when it straddles two chunks.
  input.setEncoding("utf8");
  let partial = "";
  const emit = (line: string) => onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  const onData = (chunk: string) => {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      emit(partial + chunk.slice(start, end));
      partial = "";
      start = end + 1;
    }
    partial += chunk.slice(start);
  };
  const onEnd = () => {
    if (partial) emit(partial);
  };
  input.on("data", onData);
  input.on("end", onEnd);
  return {
    close() {
      input.off("data", onData);
      input.off("end", onEnd);
    },
  };
}
