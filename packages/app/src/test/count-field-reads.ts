/**
 * Counts the field reads made on `objects` from here on. For asserting that code left them alone,
 * where its output would be the same either way.
 */
export function countFieldReads(objects: Iterable<object>): () => number {
  let reads = 0;
  for (const object of objects) {
    for (const [field, value] of Object.entries(object)) {
      const get = () => {
        reads += 1;
        return value;
      };
      Object.defineProperty(object, field, { get, enumerable: true });
    }
  }
  return () => reads;
}
