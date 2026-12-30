/** Adds dictated text after what is already written, separated by one space when it needs one. */
export function appendTranscript(existing: string, transcript: string): string {
  const needsSpace = existing.length > 0 && !/\s$/.test(existing);
  return `${existing}${needsSpace ? " " : ""}${transcript}`;
}
