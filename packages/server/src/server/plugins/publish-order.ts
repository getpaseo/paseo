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
  // A turn never rejects: it says that the earlier items are done, not that they succeeded.
  let publishTurn: Promise<unknown> = Promise.allSettled([input.after]);
  const starts = input.items.map((item) => {
    const starting = input.start(item, publishTurn);
    publishTurn = Promise.allSettled([publishTurn, starting]);
    return starting;
  });
  // Every start settles before a failure is reported, so none publishes after the caller moved on.
  const outcomes = await Promise.allSettled(starts);
  const failed = outcomes.find((outcome) => outcome.status === "rejected");
  if (failed) throw failed.reason;
}
