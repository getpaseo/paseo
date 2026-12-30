export function mergeWithRemainder(input: {
  currentOrder: string[];
  reorderedVisibleKeys: string[];
}): string[] {
  const reorderedSet = new Set(input.reorderedVisibleKeys);
  // Only the slots of items the user can drag are reordered. Anything hidden stays in its slot.
  let nextVisibleIndex = 0;
  const order = input.currentOrder.map((key) =>
    reorderedSet.has(key) ? input.reorderedVisibleKeys[nextVisibleIndex++] : key,
  );
  return order.concat(input.reorderedVisibleKeys.slice(nextVisibleIndex));
}

export function hasVisibleOrderChanged(input: {
  currentOrder: string[];
  reorderedVisibleKeys: string[];
}): boolean {
  const visibleSet = new Set(input.reorderedVisibleKeys);
  const currentVisible = input.currentOrder.filter((key) => visibleSet.has(key));
  if (currentVisible.length !== input.reorderedVisibleKeys.length) {
    return true;
  }
  return input.reorderedVisibleKeys.some((key, index) => currentVisible[index] !== key);
}
