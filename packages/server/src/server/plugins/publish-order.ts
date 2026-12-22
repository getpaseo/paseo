/**
 * Starts every item at once. Each start receives the turn it has to publish on. Turns settle in list
 * order, so a duplicate contribution goes to the item listed first however long each start takes.
 */
export async function startInPublishOrder<Item>(input: {
  items: readonly Item[];
  start: (item: Item, publishTurn: Promise<unknown>) => Promise<void>;
  /** What the first item waits for before publishing. */
  after?: Promise<unknown>;
}): Promise<void> {
  let publishTurn = input.after ?? Promise.resolve();
  await Promise.all(
    input.items.map((item) => {
      const starting = input.start(item, publishTurn);
      publishTurn = Promise.allSettled([publishTurn, starting]);
      return starting;
    }),
  );
}
