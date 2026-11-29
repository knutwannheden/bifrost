/**
 * Whether a task is still working, which its turn-level hooks alone cannot say.
 * Subagents outlive the turn that spawned them, so every path that would let a
 * task go idle has to ask here first.
 */

/** Start times of the subagents a task has outstanding, oldest first. */
const outstanding = new Map<string, number[]>();

/** Tasks whose turn has asked to end and is waiting on the subagents above. */
const heldTurns = new Set<string>();

/**
 * SubagentStop arrives over a fire-and-forget post from an async hook, so one
 * can go missing and leave a task working for as long as it stays open. This
 * bounds that to a single session.
 */
export const SUBAGENT_MAX_MS = 10 * 60_000;

/** A task quiet this long, with no subagent out and no command running, lets go of its machine. */
export const IDLE_DISCONNECT_MS = 30 * 60_000;

/**
 * Letting go of a machine can stop it, and the work on it with it, so a
 * subagent holds the machine for longer than it holds the turn.
 */
export const SUBAGENT_DISCONNECT_MAX_MS = 2 * 60 * 60_000;

/** Start times of every subagent a task's session has out, which a new turn leaves alone. */
const sessionSubagents = new Map<string, number[]>();

/** When each task last sent any hook. */
const lastHookAt = new Map<string, number>();

function live(taskId: string, at: number): number[] {
  const starts = (outstanding.get(taskId) ?? []).filter((start) => at - start < SUBAGENT_MAX_MS);
  if (starts.length > 0) outstanding.set(taskId, starts);
  else outstanding.delete(taskId);
  return starts;
}

export function subagentStarted(taskId: string, at: number = Date.now()): void {
  outstanding.set(taskId, [...live(taskId, at), at]);
  sessionSubagents.set(taskId, [...(sessionSubagents.get(taskId) ?? []), at]);
}

/** One subagent is back. True when that was the last one a held turn waited on. */
export function subagentStopped(taskId: string, at: number = Date.now()): boolean {
  const session = sessionSubagents.get(taskId)?.slice(1) ?? [];
  if (session.length > 0) sessionSubagents.set(taskId, session);
  else sessionSubagents.delete(taskId);
  const starts = live(taskId, at);
  starts.shift();
  if (starts.length > 0) outstanding.set(taskId, starts);
  else outstanding.delete(taskId);
  if (starts.length > 0 || !heldTurns.has(taskId)) return false;
  heldTurns.delete(taskId);
  return true;
}

/**
 * Whether the turn ends now. False holds it open until the subagents are back,
 * at which point `subagentStopped` reports it ending.
 */
export function turnEnded(taskId: string, at: number = Date.now()): boolean {
  if (live(taskId, at).length === 0) {
    heldTurns.delete(taskId);
    return true;
  }
  heldTurns.add(taskId);
  return false;
}

export function subagentsRunning(taskId: string, at: number = Date.now()): boolean {
  return live(taskId, at).length > 0;
}

/** Tasks whose held turn has outlasted its subagents, and so ends now. */
export function sweepHeldTurns(at: number = Date.now()): string[] {
  const ended: string[] = [];
  for (const taskId of heldTurns) {
    if (live(taskId, at).length > 0) continue;
    heldTurns.delete(taskId);
    ended.push(taskId);
  }
  return ended;
}

/** Drops a task's outstanding work, for a new prompt or a session that is gone. */
export function forgetTask(taskId: string): void {
  outstanding.delete(taskId);
  heldTurns.delete(taskId);
}

export function forgetSession(taskId: string): void {
  forgetTask(taskId);
  sessionSubagents.delete(taskId);
  lastHookAt.delete(taskId);
}

export function hookArrived(taskId: string, at: number = Date.now()): void {
  lastHookAt.set(taskId, at);
}

/**
 * Whether nothing Bifrost hears of says the task is working, so that what runs
 * on its machine decides. The last turn boundary saved with the task stands in
 * for its hooks before any arrive, so a restart does not start the wait over.
 */
export function quietForDisconnect(
  taskId: string,
  state: { midTurn: boolean; lastTurnBoundaryAt?: number },
  at: number = Date.now(),
): boolean {
  if (state.midTurn) return false;
  const heard = Math.max(lastHookAt.get(taskId) ?? 0, state.lastTurnBoundaryAt ?? 0);
  if (at - heard < IDLE_DISCONNECT_MS) return false;
  return !(sessionSubagents.get(taskId) ?? []).some((start) => at - start < SUBAGENT_DISCONNECT_MAX_MS);
}
