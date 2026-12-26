/**
 * The names of the components React has mounted under a `createRoot` container, portals included.
 * For asserting that something closed keeps no subtree, which the DOM cannot show: a component
 * that draws nothing still mounts, runs its hooks and costs a commit.
 */
export function mountedComponentNames(container: Element): string[] {
  const rootKey = Object.keys(container).find((key) => key.startsWith("__reactContainer$"));
  if (!rootKey) throw new Error("The element is not a React root container");
  // The key holds the root's first fiber; `stateNode.current` is the committed tree.
  const hostRoot = (container as unknown as Record<string, Fiber>)[rootKey];
  const names: string[] = [];
  const pending: Fiber[] = [hostRoot.stateNode.current];
  while (pending.length > 0) {
    const fiber = pending.pop()!;
    const name = componentName(fiber.type);
    if (name) names.push(name);
    if (fiber.child) pending.push(fiber.child);
    if (fiber.sibling) pending.push(fiber.sibling);
  }
  return names;
}

interface NamedType {
  displayName?: string;
  name?: string;
  /** `forwardRef` */
  render?: NamedType;
  /** `memo` */
  type?: NamedType;
}

interface Fiber {
  type: NamedType | string | null;
  child: Fiber | null;
  sibling: Fiber | null;
  stateNode: { current: Fiber };
}

function componentName(type: NamedType | string | null | undefined): string | null {
  if (!type || typeof type === "string") return null;
  const name = type.displayName || type.name;
  if (!name) return componentName(type.render ?? type.type);
  // The bundler numbers a function whose name collides with the binding it is assigned to
  // (`const Sheet = forwardRef(function Sheet() {})` compiles to `Sheet2`).
  return name.replace(/\d+$/, "");
}
