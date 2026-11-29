import type { Task } from '../shared/types.ts';
import { quietForDisconnect } from './activity-state.ts';
import { isIdle } from './prompt-sender.ts';
import { getRemoteHost, parseScriptOutput } from './remote-host.ts';
import { hasSession } from './session-manager.ts';
import { disconnectSession, getTasks } from './task-service.ts';
import { busyScript, TMUX_SOCKET } from './tmux-session.ts';

const SWEEP_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
/** The task the window shows, whose session stays read, since its tab would not join it again. */
let shownTaskId: string | null = null;
const checking = new Set<string>();

export function setShownTask(taskId: string | null): void {
  shownTaskId = taskId;
}

/**
 * Lets go of the sessions on other machines whose tasks have gone idle. Bifrost's
 * connection is what keeps such a machine running, so it may stop once none is read.
 */
export function startIdleSessions(): void {
  timer = setInterval(sweep, SWEEP_MS);
  timer.unref?.();
}

export function stopIdleSessions(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

function sweep(): void {
  for (const task of getTasks()) {
    if (task.status !== 'running' || !task.machine || task.id === shownTaskId) continue;
    if (!hasSession(task.id) || checking.has(task.id)) continue;
    if (!quietForDisconnect(task.id, { midTurn: !isIdle(task.id), lastTurnBoundaryAt: task.lastTurnBoundaryAt })) {
      continue;
    }
    checking.add(task.id);
    runsCommand(task, task.machine)
      .then((busy) => {
        if (!busy && hasSession(task.id) && task.id !== shownTaskId) disconnectSession(task.id);
      })
      .catch((err) => console.warn(`[idle] ${task.id} stays connected: ${(err as Error).message}`))
      .finally(() => checking.delete(task.id));
  }
}

async function runsCommand(task: Task, machine: string): Promise<boolean> {
  // An adopted session's agent is unknown, and Claude's commands are the ones the script can tell apart.
  const target = task.adopted ?? { socket: TMUX_SOCKET, session: task.id };
  const agent = task.adopted ? 'claude' : (task.agent ?? 'claude');
  const out = await getRemoteHost(machine).exec(busyScript(target, agent), undefined, false);
  return parseScriptOutput(out).BUSY !== 'no';
}
