import { projectEpic } from '../../shared/epic.ts';
import type { Task } from '../../shared/types.ts';
import { getTimeBucket, TIME_BUCKETS } from './time-buckets.ts';

const PINNED = 'Pinned';
const BUCKETS = [PINNED, ...TIME_BUCKETS] as const;
type Bucket = (typeof BUCKETS)[number];

/**
 * Tasks created from this date on nest under the task that started them. Before
 * it, every task a task created recorded its creator, so only an epic's nest.
 */
export const SUBTASKS_SINCE = Date.UTC(2026, 11, 4);

export interface TaskRow {
  task: Task;
  rootId: string;
  /** Steps below the top-level task its chain starts from. */
  depth: number;
  child: boolean;
  foldable: boolean;
  pinIds: string[];
}

export function taskSections(
  tasks: readonly Task[],
  {
    pinnedIds,
    collapsedBuckets,
    expandedTaskIds,
    activeTaskId,
    matchedIds,
  }: {
    pinnedIds: readonly string[];
    collapsedBuckets: readonly string[];
    expandedTaskIds: ReadonlySet<string>;
    activeTaskId: string | null;
    matchedIds: ReadonlySet<string> | null;
  },
) {
  const recency = (task: Task) => task.lastTurnBoundaryAt ?? task.createdAt;
  const open = tasks.filter((task) => task.status !== 'archived').sort((a, b) => recency(b) - recency(a));
  const byId = new Map(open.map((task) => [task.id, task]));
  const attached = new Map<string, string>();
  for (const task of open) {
    if (!task.epic) continue;
    for (const id of projectEpic(task.epic).attachedTaskIds) {
      if (!attached.has(id)) attached.set(id, task.id);
    }
  }
  const parentOf = (task: Task): Task | undefined => {
    if (task.epic) return undefined;
    const creator = task.createdByTaskId ? byId.get(task.createdByTaskId) : undefined;
    if (creator && (creator.epic || task.createdAt >= SUBTASKS_SINCE)) return creator;
    return byId.get(attached.get(task.id) ?? '');
  };

  const children = new Map<string, Task[]>();
  const parents = new Map<string, Task>();
  for (const task of open) {
    const parent = parentOf(task);
    if (!parent) continue;
    parents.set(task.id, parent);
    children.set(parent.id, [...(children.get(parent.id) ?? []), task]);
  }
  // A record naming its own descendant as creator would loop, so its chain stops where it repeats.
  const rootOf = (task: Task): Task => {
    const seen = new Set<string>();
    let at = task;
    for (let up = parents.get(at.id); up && !seen.has(up.id); up = parents.get(at.id)) {
      seen.add(at.id);
      at = up;
    }
    return at;
  };
  const ancestors = (id: string): string[] => {
    const out: string[] = [];
    for (let up = parents.get(id); up && !out.includes(up.id); up = parents.get(up.id)) out.push(up.id);
    return out;
  };

  const groups = new Map<string, { root: Task; all: Task[]; recency: number }>();
  for (const task of open) {
    const root = rootOf(task);
    const group = groups.get(root.id) ?? { root, all: [], recency: recency(root) };
    group.all.push(task);
    group.recency = Math.max(group.recency, recency(task));
    groups.set(root.id, group);
  }

  const pinned = new Set(pinnedIds);
  const sections = new Map<Bucket, { bucket: Bucket; count: number; rows: TaskRow[] }>();
  for (const { root, all, recency } of [...groups.values()].sort((a, b) => b.recency - a.recency)) {
    const pinIds = all.map((task) => task.id).filter((id) => pinned.has(id));
    // The open task and the filter's matches always show, with the tasks above them for context.
    const forced = new Set<string>();
    for (const task of all) {
      if (task.id === activeTaskId || matchedIds?.has(task.id)) {
        forced.add(task.id);
        for (const id of ancestors(task.id)) forced.add(id);
      }
    }
    if (matchedIds && !forced.has(root.id)) continue;

    const bucket = pinIds.length > 0 ? PINNED : getTimeBucket(recency);
    let section = sections.get(bucket);
    if (!section) {
      section = { bucket, count: 0, rows: [] };
      sections.set(bucket, section);
    }
    if (!matchedIds) section.count += all.length;

    const bucketFolded = !matchedIds && collapsedBuckets.includes(bucket);
    if (bucketFolded && !forced.has(root.id)) continue;

    const rows = section.rows;
    // A match shows everything below it too.
    const visit = (task: Task, depth: number, matchedAbove: boolean) => {
      const below = children.get(task.id) ?? [];
      const matched = matchedAbove || !!matchedIds?.has(task.id);
      const expanded = !bucketFolded && !matchedIds && expandedTaskIds.has(task.id);
      const foldable = !matchedIds && !bucketFolded && below.length > 0;
      rows.push({ task, rootId: root.id, depth, child: depth > 0, foldable, pinIds });
      for (const next of below) {
        if (expanded || matched || forced.has(next.id)) visit(next, depth + 1, matched);
      }
    };
    const before = rows.length;
    visit(root, 0, false);
    if (matchedIds) section.count += rows.length - before;
  }

  return BUCKETS.flatMap((bucket) => {
    const section = sections.get(bucket);
    return section ? [section] : [];
  });
}
