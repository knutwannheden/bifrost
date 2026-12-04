import { projectEpic } from './epic.ts';
import type { Task } from './types.ts';

/**
 * Tasks created from this date on nest under the task that started them. Before
 * it, every task a task created recorded its creator, so only an epic's nest.
 */
export const SUBTASKS_SINCE = Date.UTC(2026, 11, 4);

/** The task each of these is listed under, by the id of the task listed: its creator, or an epic it is attached to. */
export function taskParents(tasks: readonly Task[]): Map<string, Task> {
  const open = tasks.filter((task) => task.status !== 'archived');
  const byId = new Map(open.map((task) => [task.id, task]));
  const attached = new Map<string, string>();
  for (const task of open) {
    if (!task.epic) continue;
    for (const id of projectEpic(task.epic).attachedTaskIds) {
      if (!attached.has(id)) attached.set(id, task.id);
    }
  }
  const parents = new Map<string, Task>();
  for (const task of open) {
    if (task.epic) continue;
    const creator = task.createdByTaskId ? byId.get(task.createdByTaskId) : undefined;
    const parent =
      creator && (creator.epic || task.createdAt >= SUBTASKS_SINCE) ? creator : byId.get(attached.get(task.id) ?? '');
    if (parent) parents.set(task.id, parent);
  }
  return parents;
}
