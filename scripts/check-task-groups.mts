import assert from 'node:assert/strict';
import { taskSections } from '../src/renderer/utils/task-groups.ts';
import { SUBTASKS_SINCE } from '../src/shared/subtasks.ts';
import type { EpicState, Task } from '../src/shared/types.ts';

const now = Date.now();
const old = now - 14 * 24 * 60 * 60 * 1000;
const epic: EpicState = { goal: 'Ship the feature', template: 'Review each change', updates: [], checkedThrough: 0 };
const task = (id: string, fields: Partial<Task> = {}): Task => ({
  id,
  name: id,
  repoId: 'repo',
  baseBranch: 'main',
  branch: id,
  worktreePath: `/worktrees/${id}`,
  status: 'running',
  hasUnread: false,
  createdAt: old,
  ...fields,
});
const root = task('epic', { epic });
const worker = task('worker', { createdByTaskId: root.id, lastTurnBoundaryAt: now });
const companion = task('companion', { createdByTaskId: root.id });

const sections = (tasks: Task[], overrides: Partial<Parameters<typeof taskSections>[1]> = {}) =>
  taskSections(tasks, {
    pinnedIds: [],
    collapsedBuckets: [],
    expandedTaskIds: new Set(),
    activeTaskId: null,
    matchedIds: null,
    hideClosed: false,
    ...overrides,
  });
const rows = (result: ReturnType<typeof sections>) => result.flatMap(({ rows }) => rows.map(({ task }) => task.id));

const recentGroup = sections([companion, worker, root]);
assert.equal(recentGroup[0]?.bucket, 'Last 10 minutes', 'a recent worker moves the entire epic');
assert.deepEqual(rows(recentGroup), ['epic'], 'an epic starts collapsed');
assert.deepEqual(
  rows(sections([companion, worker, root], { expandedTaskIds: new Set([root.id]) })),
  ['epic', 'worker', 'companion'],
  'expanding an epic reveals its workers',
);

const folded = sections([root, worker, companion], {
  collapsedBuckets: ['Last 10 minutes'],
  activeTaskId: worker.id,
});
assert.deepEqual(rows(folded), ['epic', 'worker'], 'a folded section keeps the selected worker and its parent visible');
const filtered = sections([root, worker, companion], {
  collapsedBuckets: ['Last 10 minutes'],
  matchedIds: new Set([companion.id]),
});
assert.deepEqual(rows(filtered), ['epic', 'companion'], 'a matching worker overrides both folds and gives it context');

const inherited = task('inherited', { createdByTaskId: 'old-coordinator', lastTurnBoundaryAt: now });
const epicWithAttachment = task('epic', {
  epic: {
    ...epic,
    updates: [{ kind: 'attach', taskId: inherited.id, seq: 1, at: now, authorTaskId: root.id }],
  },
});
const pinned = sections([epicWithAttachment, inherited], {
  pinnedIds: [inherited.id],
  expandedTaskIds: new Set([root.id]),
});
assert.equal(pinned[0]?.bucket, 'Pinned', 'pinning a member pins the group');
assert.deepEqual(rows(pinned), ['epic', 'inherited'], 'an attached worker is grouped by the current epic');

const archived = sections([{ ...root, status: 'archived' }, worker]);
assert.deepEqual(rows(archived), ['worker'], 'the archived parent leaves its live worker available');
assert.equal(archived[0]?.rows[0]?.child, false, 'the worker returns to its own row');

const ordinary = sections([{ ...root, epic: undefined }, worker]);
assert.deepEqual(
  rows(ordinary),
  ['worker', 'epic'],
  'a task from before subtasks stays apart from a creator not an epic',
);

const lead = task('lead', { createdAt: SUBTASKS_SINCE + 1 });
const step = task('step', { createdAt: SUBTASKS_SINCE + 2, createdByTaskId: lead.id });
const deeper = task('deeper', { createdAt: SUBTASKS_SINCE + 3, createdByTaskId: step.id, lastTurnBoundaryAt: now });
const chain = [deeper, lead, step];
assert.deepEqual(rows(sections(chain)), ['lead'], 'a task starts with its subtasks folded');
assert.deepEqual(
  rows(sections(chain, { expandedTaskIds: new Set([lead.id]) })),
  ['lead', 'step'],
  'expanding a task shows its subtasks, each folded in turn',
);
const unfolded = sections(chain, { expandedTaskIds: new Set([lead.id, step.id]) });
assert.deepEqual(
  unfolded.flatMap(({ rows }) => rows.map((row) => [row.task.id, row.depth])),
  [
    ['lead', 0],
    ['step', 1],
    ['deeper', 2],
  ],
  'a chain of subtasks nests one level per step',
);
assert.equal(unfolded[0]?.bucket, 'Last 10 minutes', 'a recent subtask anywhere in the chain moves it');
assert.deepEqual(
  rows(sections(chain, { activeTaskId: deeper.id })),
  ['lead', 'step', 'deeper'],
  'the open subtask shows with the tasks above it',
);
assert.deepEqual(
  rows(sections(chain, { matchedIds: new Set([deeper.id]) })),
  ['lead', 'step', 'deeper'],
  'a matching subtask shows with the tasks above it',
);

const closed = (id: string, fields: Partial<Task> = {}) =>
  task(id, { status: 'stopped', createdAt: SUBTASKS_SINCE + 4, ...fields });
const owner = task('owner', { createdAt: SUBTASKS_SINCE + 4 });
const parent = closed('parent', { createdByTaskId: owner.id });
const family = [
  owner,
  parent,
  task('open-step', { createdAt: SUBTASKS_SINCE + 5, createdByTaskId: parent.id }),
  closed('closed-step', { createdByTaskId: parent.id }),
  closed('done'),
  task('busy'),
];
const hiding = { hideClosed: true, expandedTaskIds: new Set([owner.id, parent.id]) };
assert.deepEqual(
  rows(sections(family, hiding)),
  ['owner', 'parent', 'open-step', 'busy'],
  'hiding closed tasks keeps a closed task whose subtask is still listed',
);
assert.deepEqual(
  rows(sections(family, { ...hiding, activeTaskId: 'done' })),
  ['owner', 'parent', 'open-step', 'done', 'busy'],
  'the open task stays listed when it is closed',
);
assert.deepEqual(
  rows(sections(family, { ...hiding, matchedIds: new Set(['done']) })),
  ['done'],
  'a filter finds closed tasks while they are hidden',
);

console.log('Epic task groups passed');
