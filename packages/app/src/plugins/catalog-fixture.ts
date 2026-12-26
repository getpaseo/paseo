/**
 * Completes a catalog entry in tests. The bundle is its own identity, so fixtures with different
 * code are different code to the approval gate, as they are in the app.
 */
export function catalogFixture<T extends { clientBundle: string }>(
  entry: T,
): T & { clientBundleHash: string } {
  return { ...entry, clientBundleHash: entry.clientBundle };
}
