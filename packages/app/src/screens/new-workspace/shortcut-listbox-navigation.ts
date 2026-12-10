export interface OptionGeometry {
  value: string;
  left: number;
  top: number;
  width: number;
  height: number;
}

export type ShortcutNavigationKey =
  | "ArrowRight"
  | "ArrowLeft"
  | "ArrowDown"
  | "ArrowUp"
  | "Home"
  | "End";

interface VisualRow {
  top: number;
  height: number;
  items: OptionGeometry[];
}

function groupVisualRows(geometries: readonly OptionGeometry[]): VisualRow[] {
  const rows: VisualRow[] = [];
  for (const item of geometries) {
    const previous = rows.at(-1);
    if (previous) {
      const tolerance = Math.max(4, Math.min(item.height, previous.height) / 2);
      if (Math.abs(item.top - previous.top) <= tolerance) {
        previous.items.push(item);
        continue;
      }
    }
    rows.push({ top: item.top, height: item.height, items: [item] });
  }
  return rows;
}

function closestByCenterX(items: readonly OptionGeometry[], targetCenterX: number): OptionGeometry {
  let best = items[0]!;
  let bestDistance = Math.abs(best.left + best.width / 2 - targetCenterX);
  for (let index = 1; index < items.length; index += 1) {
    const candidate = items[index]!;
    const distance = Math.abs(candidate.left + candidate.width / 2 - targetCenterX);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function resolveVerticalGeometryTarget(input: {
  geometries: readonly OptionGeometry[];
  currentValue: string;
  direction: 1 | -1;
}): string | null {
  const rows = groupVisualRows(input.geometries);
  if (rows.length < 2) return null;

  const rowIndex = rows.findIndex((row) =>
    row.items.some((item) => item.value === input.currentValue),
  );
  if (rowIndex < 0) return null;

  const currentItem = rows[rowIndex]!.items.find((item) => item.value === input.currentValue);
  if (!currentItem) return null;

  const targetRowIndex = rowIndex + input.direction;
  if (targetRowIndex < 0 || targetRowIndex >= rows.length) {
    return input.currentValue;
  }

  const targetRow = rows[targetRowIndex]!;
  const centerX = currentItem.left + currentItem.width / 2;
  return closestByCenterX(targetRow.items, centerX).value;
}

export function resolveShortcutNavigationTarget(input: {
  enabledValues: readonly string[];
  currentValue: string;
  key: ShortcutNavigationKey;
  geometries?: readonly OptionGeometry[];
}): string | null {
  const { enabledValues, currentValue, key, geometries } = input;
  if (enabledValues.length === 0) return null;

  if (key === "Home") return enabledValues[0]!;
  if (key === "End") return enabledValues[enabledValues.length - 1]!;

  const currentIndex = enabledValues.indexOf(currentValue);
  if (currentIndex < 0) return enabledValues[0]!;

  if (key === "ArrowRight") {
    return enabledValues[(currentIndex + 1) % enabledValues.length]!;
  }
  if (key === "ArrowLeft") {
    return enabledValues[(currentIndex - 1 + enabledValues.length) % enabledValues.length]!;
  }

  const direction = key === "ArrowDown" ? 1 : -1;
  if (geometries && geometries.length > 0) {
    const verticalTarget = resolveVerticalGeometryTarget({
      geometries,
      currentValue,
      direction,
    });
    if (verticalTarget !== null) return verticalTarget;
  }

  return enabledValues[(currentIndex + direction + enabledValues.length) % enabledValues.length]!;
}
