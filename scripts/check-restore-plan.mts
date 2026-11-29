/**
 * A starting Bifrost joins the sessions still running in tmux at once, and
 * leaves the rest for their tabs. A session id that cannot resume is dropped,
 * but never one a running session uses. Run with `npm run check:restore-plan`.
 */
import { IDLE_DISCONNECT_MS } from '../src/main/activity-state.ts';
import { machinesInUse, planRestore } from '../src/main/restore-plan.ts';
import type { Task } from '../src/shared/types.ts';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAIL'} — ${name}${ok || !detail ? '' : `\n  ${detail}`}`);
}
const show = (value: unknown) => JSON.stringify(value);

const task = (id: string, extra: Partial<Task> = {}): Task =>
  ({ id, name: id, worktreePath: `/wt/${id}`, sessionId: `sid-${id}`, status: 'running', ...extra }) as Task;
const everyTranscriptStale = () => true;
const everyWorktreeThere = () => true;

{
  const plan = planRestore([task('live')], new Set(['live']), everyTranscriptStale, everyWorktreeThere);
  check(
    'a task whose session still runs in tmux is joined at once and keeps its session id',
    show(plan.join) === show(['live']) && plan.defer.length === 0 && plan.dropSessionId.length === 0,
    show(plan),
  );
}

{
  const plan = planRestore([task('gone')], new Set(), everyTranscriptStale, everyWorktreeThere);
  check(
    'a task whose session is gone waits for its tab and drops a session id that cannot resume',
    plan.join.length === 0 && show(plan.defer) === show(['gone']) && show(plan.dropSessionId) === show(['gone']),
    show(plan),
  );
}

{
  const remote = task('remote', { machine: 'perf' });
  const missing = task('missing');
  const plan = planRestore(
    [remote, missing],
    new Set(['remote']),
    everyTranscriptStale,
    (p) => p !== missing.worktreePath,
  );
  check(
    'a task on another machine waits for its tab with its session id, and one whose worktree is gone stays stopped',
    plan.join.length === 0 &&
      show(plan.defer) === show(['remote']) &&
      plan.dropSessionId.length === 0 &&
      plan.rejoinIfRunning.length === 0,
    show(plan),
  );
}

{
  const now = 100 * IDLE_DISCONNECT_MS;
  const recent = task('recent', { machine: 'perf', lastTurnBoundaryAt: now - IDLE_DISCONNECT_MS + 1 });
  const quiet = task('quiet', { machine: 'perf', lastTurnBoundaryAt: now - IDLE_DISCONNECT_MS });
  const plan = planRestore([recent, quiet], new Set(), everyTranscriptStale, everyWorktreeThere, now);
  check(
    'a task on another machine with a turn since the idle wait began is joined where its machine is running',
    show(plan.rejoinIfRunning) === show(['recent']) && show(plan.defer) === show(['recent', 'quiet']),
    show(plan),
  );
}

{
  const machines = machinesInUse([
    task('a', { machine: 'perf' }),
    task('b', { machine: 'perf' }),
    task('c', { machine: 'recipes', status: 'stopped' }),
    task('d', { machine: 'old', status: 'archived' }),
    task('e'),
  ]);
  check(
    'a starting Bifrost connects ahead to each machine an open task is on, once, and to none a closed task is on',
    show(machines) === show(['perf']),
    show(machines),
  );
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
