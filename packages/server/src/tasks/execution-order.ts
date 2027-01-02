import type { Task, TaskStore } from "./types.js";
import {
  buildChildrenMap,
  compareCreated,
  loadScopedTaskGraph,
  sortByPriorityThenCreated,
} from "./task-graph.js";

export interface ExecutionOrderResult {
  /** Tasks in execution order (done first, then pending) */
  timeline: Task[];
  /** Map from task ID to execution order index */
  orderMap: Map<string, number>;
  /** Task IDs that are blocked/unreachable */
  blocked: Set<string>;
}

function comparePendingTasks(pendingTasks: Task[], aIdx: number, bIdx: number): number {
  const cmp = sortByPriorityThenCreated(pendingTasks[aIdx], pendingTasks[bIdx]);
  // Break ties by original candidate order to match stable Array.prototype.sort.
  return cmp !== 0 ? cmp : aIdx - bIdx;
}

function siftUp(heap: number[], startPos: number, pendingTasks: Task[]): void {
  let pos = startPos;
  const item = heap[pos];
  while (pos > 0) {
    const parent = (pos - 1) >> 1;
    if (comparePendingTasks(pendingTasks, item, heap[parent]) >= 0) break;
    heap[pos] = heap[parent];
    pos = parent;
  }
  heap[pos] = item;
}

function siftDown(heap: number[], startPos: number, pendingTasks: Task[]): void {
  const len = heap.length;
  let pos = startPos;
  const item = heap[pos];
  const half = len >> 1;
  while (pos < half) {
    let child = (pos << 1) + 1;
    const right = child + 1;
    if (right < len && comparePendingTasks(pendingTasks, heap[right], heap[child]) < 0) {
      child = right;
    }
    if (comparePendingTasks(pendingTasks, item, heap[child]) <= 0) break;
    heap[pos] = heap[child];
    pos = child;
  }
  heap[pos] = item;
}

function heapPush(heap: number[], idx: number, pendingTasks: Task[]): void {
  heap.push(idx);
  siftUp(heap, heap.length - 1, pendingTasks);
}

function heapPop(heap: number[], pendingTasks: Task[]): number {
  const top = heap[0];
  const last = heap.pop()!;
  if (heap.length > 0) {
    heap[0] = last;
    siftDown(heap, 0, pendingTasks);
  }
  return top;
}

function addDependentEdge(
  dependents: (number[] | undefined)[],
  blockerIdx: number,
  dependentIdx: number,
): void {
  let list = dependents[blockerIdx];
  if (!list) {
    list = [];
    dependents[blockerIdx] = list;
  }
  list.push(dependentIdx);
}

function collectTaskBlockers(
  task: Task,
  idx: number,
  graph: Awaited<ReturnType<typeof loadScopedTaskGraph>>,
  pendingIndex: Map<string, number>,
  dependents: (number[] | undefined)[],
): number {
  let blockers = 0;

  for (const depId of task.deps) {
    if (graph.doneTaskIds.has(depId)) continue;
    const depIdx = pendingIndex.get(depId);
    if (depIdx === undefined) return -1;
    blockers++;
    addDependentEdge(dependents, depIdx, idx);
  }

  const children = graph.childrenMap.get(task.id);
  if (children) {
    for (const child of children) {
      if (!graph.candidateIds.has(child.id) || graph.doneTaskIds.has(child.id)) continue;
      const childIdx = pendingIndex.get(child.id);
      if (childIdx === undefined) return -1;
      blockers++;
      addDependentEdge(dependents, childIdx, idx);
    }
  }

  return blockers;
}

/**
 * Computes execution order for tasks within a scope.
 * Simulates running `task ready` repeatedly until no tasks remain.
 *
 * @param store - Task store for fetching tasks
 * @param scopeId - Optional scope task ID (if omitted, uses all tasks)
 * @returns Execution order result with timeline, order map, and blocked tasks
 */
export async function computeExecutionOrder(
  store: TaskStore,
  scopeId?: string,
): Promise<ExecutionOrderResult> {
  const graph = await loadScopedTaskGraph(store, scopeId);

  const done: Task[] = [];
  const remaining = new Set<string>();
  for (const task of graph.candidates) {
    if (task.status === "done") {
      done.push(task);
    } else if (task.status === "open" || task.status === "in_progress") {
      remaining.add(task.id);
    }
  }

  const timeline: Task[] = [];
  const orderMap = new Map<string, number>();
  let orderIdx = 0;

  done.sort((a, b) => compareCreated(a.created, b.created));
  for (const t of done) {
    timeline.push(t);
    orderMap.set(t.id, orderIdx++);
  }

  if (remaining.size === 0) {
    return { timeline, orderMap, blocked: remaining };
  }

  // Index pending tasks in `remaining` iteration order so heap tie-breaking matches
  // stable Array.prototype.sort on getTasksById(graph, remaining).
  const pendingTasks: Task[] = [];
  const pendingIndex = new Map<string, number>();
  for (const taskId of remaining) {
    const task = graph.taskMap.get(taskId);
    if (task) {
      pendingIndex.set(taskId, pendingTasks.length);
      pendingTasks.push(task);
    }
  }

  const pendingCount = pendingTasks.length;
  const remainingBlockers = new Int32Array(pendingCount);
  const dependents = Array.from<number[] | undefined>({ length: pendingCount });
  const heap: number[] = [];

  for (let idx = 0; idx < pendingCount; idx++) {
    const blockers = collectTaskBlockers(pendingTasks[idx], idx, graph, pendingIndex, dependents);
    remainingBlockers[idx] = blockers;
    if (blockers === 0) {
      heap.push(idx);
    }
  }
  for (let pos = (heap.length >> 1) - 1; pos >= 0; pos--) {
    siftDown(heap, pos, pendingTasks);
  }

  // Kahn's topological execution order
  while (heap.length > 0) {
    const nextIdx = heapPop(heap, pendingTasks);
    const nextTask = pendingTasks[nextIdx];
    timeline.push(nextTask);
    orderMap.set(nextTask.id, orderIdx++);
    remaining.delete(nextTask.id);

    const unlocked = dependents[nextIdx];
    if (unlocked) {
      for (const depIdx of unlocked) {
        if (--remainingBlockers[depIdx] === 0) {
          heapPush(heap, depIdx, pendingTasks);
        }
      }
    }
  }

  // Remaining are blocked/unreachable
  const blocked = remaining;

  return { timeline, orderMap, blocked };
}

/**
 * Builds a map of parent ID to children sorted by execution order.
 */
export function buildSortedChildrenMap(
  tasks: Task[],
  orderMap: Map<string, number>,
): Map<string, Task[]> {
  const childrenMap = buildChildrenMap(tasks);

  for (const [parentId, children] of childrenMap) {
    children.sort((a, b) => {
      const orderA = orderMap.get(a.id) ?? Infinity;
      const orderB = orderMap.get(b.id) ?? Infinity;
      return orderA - orderB;
    });
    childrenMap.set(parentId, children);
  }

  return childrenMap;
}
