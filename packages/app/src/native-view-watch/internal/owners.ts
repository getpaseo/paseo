interface DevFiber {
  type?: unknown;
  _debugOwner?: DevFiber | null;
}

function componentName(type: unknown): string | null {
  if (typeof type === "function") return type.name || null;
  if (typeof type !== "object" || type === null) return null;
  const { displayName, render, type: inner } = type as Record<string, unknown>;
  if (typeof displayName === "string") return displayName;
  return componentName(render ?? inner);
}

/** Components that wrap every view, so naming them says nothing. */
const WRAPPERS = new Set(["View", "UnistylesComponent"]);

/** The components that wrote a view, nearest first, from React's development-only fiber data. */
export function ownerNames(fiber: object): string[] {
  const names: string[] = [];
  let owner = (fiber as DevFiber)._debugOwner;
  while (owner && names.length < 6) {
    const name = componentName(owner.type);
    if (name && !WRAPPERS.has(name) && name !== names.at(-1)) names.push(name);
    owner = owner._debugOwner;
  }
  return names;
}
