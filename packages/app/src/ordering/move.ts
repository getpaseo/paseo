export type OrderAnchor = { before: string } | { after: string } | { kind: "end" };
export interface OrderMove {
  moved: string;
  anchor: OrderAnchor;
  alternatives: OrderAnchor[];
  initialOrder: string[];
  crossed?: string[];
}
export interface CreateOrderMoveInput {
  moved: string;
  order: readonly string[];
  previousOrder?: readonly string[];
}

function computeCrossedKeys(
  moved: string,
  order: readonly string[],
  previousOrder?: readonly string[],
): string[] | undefined {
  if (!previousOrder) return undefined;
  const prevIndex = previousOrder.indexOf(moved);
  const nextIndex = order.indexOf(moved);
  if (prevIndex < 0 || nextIndex < 0) return undefined;
  const prevWithout = previousOrder.filter((key) => key !== moved);
  const nextWithout = order.filter((key) => key !== moved);
  const prevPos = new Map(prevWithout.map((key, idx) => [key, idx]));
  const crossed: string[] = [];
  for (let idx = 0; idx < nextWithout.length; idx++) {
    const key = nextWithout[idx]!;
    const wasBefore = (prevPos.get(key) ?? -1) < prevIndex;
    const isBefore = idx < nextIndex;
    if (prevPos.has(key) && wasBefore !== isBefore) crossed.push(key);
  }
  return crossed;
}

export function createOrderMove({ moved, order, previousOrder }: CreateOrderMoveInput): OrderMove {
  const index = order.indexOf(moved);
  const anchors: OrderAnchor[] = [];
  for (let distance = 1; distance < order.length; distance++) {
    const next = order[index + distance];
    const previous = order[index - distance];
    if (next !== undefined) anchors.push({ before: next });
    if (previous !== undefined) anchors.push({ after: previous });
  }
  const crossed = computeCrossedKeys(moved, order, previousOrder);
  return {
    moved,
    initialOrder: [...order],
    anchor: anchors[0] ?? { kind: "end" },
    alternatives: anchors.slice(1),
    ...(crossed !== undefined ? { crossed } : {}),
  };
}

function insertAtAnchor(next: string[], item: string, anchor: OrderAnchor): boolean {
  if ("kind" in anchor) return false;
  const key = "before" in anchor ? anchor.before : anchor.after;
  const index = next.indexOf(key);
  if (index < 0) return false;
  next.splice(index + ("after" in anchor ? 1 : 0), 0, item);
  return true;
}

function selectUnpersistedPeersToMaterialize(
  persistedSet: ReadonlySet<string>,
  move: OrderMove,
  available: ReadonlySet<string>,
): string[] {
  const withoutMoved = move.initialOrder.filter((key) => key !== move.moved);
  if (move.crossed !== undefined) {
    const crossedSet = new Set(move.crossed);
    return withoutMoved.filter(
      (key) => crossedSet.has(key) && available.has(key) && !persistedSet.has(key),
    );
  }
  // Fallback when pre-gesture order is unavailable: materialize only the contiguous unpersisted
  // neighbor span immediately bordering `moved` in `initialOrder`.
  const movedIndex = move.initialOrder.indexOf(move.moved);
  if (movedIndex < 0) return [];
  const selected = new Set<string>();
  for (let i = movedIndex - 1; i >= 0; i--) {
    const key = move.initialOrder[i]!;
    if (persistedSet.has(key)) break;
    if (available.has(key)) selected.add(key);
  }
  for (let i = movedIndex + 1; i < move.initialOrder.length; i++) {
    const key = move.initialOrder[i]!;
    if (persistedSet.has(key)) break;
    if (available.has(key)) selected.add(key);
  }
  return withoutMoved.filter((key) => selected.has(key));
}

function materializePeers(next: string[], peers: readonly string[], move: OrderMove): void {
  if (peers.length === 0) return;
  const withoutMoved = move.initialOrder.filter((key) => key !== move.moved);
  const posInInitial = new Map(withoutMoved.map((key, idx) => [key, idx]));
  for (const peer of peers) {
    if (next.includes(peer)) continue;
    const peerPos = posInInitial.get(peer);
    if (peerPos === undefined) {
      next.push(peer);
      continue;
    }
    // Place relative to the nearest already-present key in `withoutMoved` so peers land in
    // their exact relative positions around persisted keys (never using `moved`'s anchors).
    let inserted = false;
    for (let i = peerPos + 1; i < withoutMoved.length; i++) {
      const idx = next.indexOf(withoutMoved[i]!);
      if (idx >= 0) {
        next.splice(idx, 0, peer);
        inserted = true;
        break;
      }
    }
    if (!inserted) {
      for (let i = peerPos - 1; i >= 0; i--) {
        const idx = next.indexOf(withoutMoved[i]!);
        if (idx >= 0) {
          next.splice(idx + 1, 0, peer);
          inserted = true;
          break;
        }
      }
    }
    if (!inserted) next.push(peer);
  }
}

export function applyOrderMove(
  order: readonly string[],
  move: OrderMove,
  available?: ReadonlySet<string>,
): string[] {
  const next = order.filter((key) => key !== move.moved);
  if (available) {
    const persistedSet = new Set(next);
    const peers = selectUnpersistedPeersToMaterialize(persistedSet, move, available);
    materializePeers(next, peers, move);
  }
  if (insertAtAnchor(next, move.moved, move.anchor)) return next;
  for (const anchor of move.alternatives) {
    if (insertAtAnchor(next, move.moved, anchor)) return next;
  }
  // New keys in an established scope contribute only their explicit anchor relation.
  const anchor = move.anchor;
  if ("before" in anchor) next.push(move.moved, anchor.before);
  else if ("after" in anchor) next.push(anchor.after, move.moved);
  else next.push(move.moved);
  return next;
}
