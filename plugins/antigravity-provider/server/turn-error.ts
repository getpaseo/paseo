// agy can end a failed turn with end_turn and put the error in assistant text.
// After prose, require both newline boundaries to avoid matching quoted warnings.
const trailingWarning = /\r?\n⚠\ufe0f?[ \t]+([^\r\n]+)\r?\n$/;
const standaloneWarning = /^(?:\r?\n)?⚠\ufe0f?[ \t]*([^\r\n]+)(?:\r?\n)?$/;
const statusError = /^[A-Z][A-Z0-9_]+ \(code \d{3}\): [^\r\n]+$/;
const executorError = /^(?:agent executor error|failed to construct executor): [^\r\n]+$/;

export function parseTurnError(text: string): string | null {
  const trailing = trailingWarning.exec(text)?.[1];
  if (trailing && (statusError.test(trailing) || executorError.test(trailing))) return trailing;

  const standalone = standaloneWarning.exec(text)?.[1];
  if (standalone && statusError.test(standalone)) return standalone;

  // Older executor errors can omit the icon or separate it with arbitrary whitespace.
  const legacy = text.replace(/^⚠\ufe0f?\s*/, "").replace(/\r?\n$/, "");
  return executorError.test(legacy) ? legacy : null;
}
