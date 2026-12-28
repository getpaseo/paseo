export interface PlaceableProvider {
  presentation: { order?: number };
  /** The original of a duplicate, null for every other provider. */
  derivedFromProviderId: string | null;
}

/**
 * The ids of `providers` in the order they are listed, given them in the order they were
 * registered. Providers with an `order` come first, lowest first. The rest keep their registration
 * order, except that a duplicate follows its original and the duplicates already listed after it.
 */
export function providerOrder(providers: Record<string, PlaceableProvider>): string[] {
  const registered = Object.entries(providers);
  const listed = registered
    .flatMap(([id, { presentation }]) =>
      presentation.order === undefined ? [] : [{ id, order: presentation.order }],
    )
    .sort((left, right) => left.order - right.order)
    .map(({ id }) => id);

  for (const [id, { presentation, derivedFromProviderId: original }] of registered) {
    if (presentation.order !== undefined) continue;
    if (original === null) {
      listed.push(id);
      continue;
    }
    // An original is registered before its duplicates, so it is already listed.
    let place = listed.indexOf(original) + 1;
    while (place < listed.length && providers[listed[place]!]!.derivedFromProviderId === original) {
      place++;
    }
    listed.splice(place, 0, id);
  }
  return listed;
}
