import type { AgentFileExplorerState } from "@/stores/session-store";

const BITS_PER_LEVEL = 5;
const BRANCH_MASK = (1 << BITS_PER_LEVEL) - 1;

interface Branch {
  readonly children: ReadonlyMap<number, Node>;
}

interface Leaf {
  readonly hash: number;
  readonly key: string;
  readonly state: AgentFileExplorerState;
  readonly collisions?: ReadonlyMap<string, AgentFileExplorerState>;
}

type Node = Branch | Leaf;

function workspaceHash(key: string): number {
  let hash = 2_166_136_261;
  for (let index = 0; index < key.length; index++) {
    hash = Math.imul(hash ^ key.charCodeAt(index), 16_777_619);
  }
  return hash >>> 0;
}

function write(
  node: Node | undefined,
  key: string,
  state: AgentFileExplorerState,
  hash: number,
  shift: number,
): Node {
  if (!node) return { hash, key, state };
  if ("key" in node && node.hash === hash) {
    if (node.key === key) return { ...node, state };
    return { ...node, collisions: new Map(node.collisions).set(key, state) };
  }

  const children =
    "children" in node
      ? new Map(node.children)
      : new Map<number, Node>([[(node.hash >>> shift) & BRANCH_MASK, node]]);
  const branch = (hash >>> shift) & BRANCH_MASK;
  children.set(branch, write(children.get(branch), key, state, hash, shift + BITS_PER_LEVEL));
  return { children };
}

/** Store snapshots share every hash branch outside the updated workspace. */
export class WorkspaceExplorerCache {
  constructor(private readonly root?: Node) {}

  get(key: string): AgentFileExplorerState | undefined {
    const hash = workspaceHash(key);
    let node = this.root;
    let shift = 0;
    while (node && "children" in node) {
      node = node.children.get((hash >>> shift) & BRANCH_MASK);
      shift += BITS_PER_LEVEL;
    }
    return node?.key === key ? node.state : node?.collisions?.get(key);
  }

  with(key: string, state: AgentFileExplorerState): WorkspaceExplorerCache {
    return new WorkspaceExplorerCache(write(this.root, key, state, workspaceHash(key), 0));
  }
}
