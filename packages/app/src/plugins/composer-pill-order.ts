export type ComposerPillOrderSlot = "leading" | "default" | "trailing";

export function normalizeComposerPillOrder(label: string, order: unknown): number | undefined {
  if (order === undefined) return undefined;
  if (typeof order !== "number" || !Number.isFinite(order)) {
    throw new Error(`${label} order must be a finite number`);
  }
  return order === 0 ? 0 : order;
}

export function composerPillOrderOf(order: number | undefined): number {
  return order ?? 0;
}

export function matchesComposerPillSlot(
  order: number | undefined,
  slot?: ComposerPillOrderSlot,
): boolean {
  if (!slot) return true;
  const value = composerPillOrderOf(order);
  if (slot === "leading") return value < 0;
  if (slot === "trailing") return value > 0;
  return value === 0;
}

export function sortByComposerPillOrder<T>(
  items: readonly T[],
  getOrder: (item: T) => number | undefined,
): T[] {
  return [...items].sort(
    (left, right) => composerPillOrderOf(getOrder(left)) - composerPillOrderOf(getOrder(right)),
  );
}
