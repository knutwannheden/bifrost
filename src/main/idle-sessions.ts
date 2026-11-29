import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import type { Task } from '../shared/types.ts';
import { quietForDisconnect } from './activity-state.ts';
import { loadConfig } from './config.ts';
import { CONSOLE_SESSION_ID } from './console-service.ts';
import { sleepInstance } from './instance-link.ts';
import { peerOf, peerPort, peerTasks, postToPeer } from './peers.ts';
import { isIdle } from './prompt-sender.ts';
import { getRemoteHost, parseScriptOutput } from './remote-host.ts';
import { createRemoteSession, detachSession, hasSession } from './session-manager.ts';
import { disconnectSession, getTasks } from './task-service.ts';
import { busyScript, TMUX_SOCKET } from './tmux-session.ts';

const execFile = promisify(execFileCb);
const SWEEP_MS = 60_000;

let timer: ReturnType<typeof setInterval> | null = null;
/** The task the window shows, whose session stays read, since its tab would not join it again. */
let shownTaskId: string | null = null;
const checking = new Set<string>();
/** Tasks of other machines' instances whose sessions this window stopped reading while idle. */
const detachedPeerSessions = new Set<string>();

/**
 * Lets go of the sessions on other machines whose tasks have gone idle, and
 * stops a machine's instance once all its tasks have. Bifrost's connection is
 * what keeps such a machine running, so it may stop once nothing is read there.
 */
export function startIdleSessions(): void {
  timer = setInterval(() => {
    sweep();
    sweepInstances().catch((err) => console.warn(`[idle] ${(err as Error).message}`));
  }, SWEEP_MS);
  timer.unref?.();
}

export function stopIdleSessions(): void {
  if (timer) clearInterval(timer);
  timer = null;
}

/** Called once the task's owner has been told the window shows it, so a session read again finds it started. */
export function showTask(taskId: string | null): void {
  shownTaskId = taskId;
  if (!taskId || !detachedPeerSessions.delete(taskId)) return;
  const task = peerTasks().find((t) => t.id === taskId);
  const peer = peerOf(taskId);
  if (task?.status === 'running' && peer && !hasSession(taskId)) {
    createRemoteSession(taskId, getRemoteHost(peer), { name: task.name, redraw: true });
  }
}

function quiet(task: Task): boolean {
  return quietForDisconnect(task.id, { midTurn: !isIdle(task.id), lastTurnBoundaryAt: task.lastTurnBoundaryAt });
}

function sweep(): void {
  for (const task of getTasks()) {
    if (task.status !== 'running' || !task.machine || task.id === shownTaskId) continue;
    if (!hasSession(task.id) || checking.has(task.id) || !quiet(task)) continue;
    checking.add(task.id);
    runsCommand(task, task.machine)
      .then((busy) => {
        if (!busy && hasSession(task.id) && task.id !== shownTaskId) disconnectSession(task.id);
      })
      .catch((err) => console.warn(`[idle] ${task.id} stays connected: ${(err as Error).message}`))
      .finally(() => checking.delete(task.id));
  }
}

function target(task: Task): { socket: string; session: string } {
  return task.adopted ?? { socket: TMUX_SOCKET, session: task.id };
}

/** An adopted session's agent is unknown, and Claude's commands are the ones the script can tell apart. */
function agentOf(task: Task) {
  return task.adopted ? 'claude' : (task.agent ?? 'claude');
}

async function runsCommand(task: Task, machine: string): Promise<boolean> {
  const out = await getRemoteHost(machine).exec(busyScript(target(task), agentOf(task)), undefined, false);
  return parseScriptOutput(out).BUSY !== 'no';
}

/** This instance's running tasks, and which of them are idle, for the IDE deciding whether to stop it. */
export async function idleTasks(): Promise<{ running: string[]; idle: string[] }> {
  const running = getTasks().filter((t) => t.status === 'running' && !t.machine);
  const idle: string[] = [];
  for (const task of running) {
    if (!quiet(task)) continue;
    const { stdout } = await execFile('sh', ['-c', busyScript(target(task), agentOf(task))]);
    if (parseScriptOutput(stdout).BUSY === 'no') idle.push(task.id);
  }
  return { running: running.map((t) => t.id), idle };
}

async function sweepInstances(): Promise<void> {
  // Only the IDE links to other machines' instances.
  if (process.env.BIFROST_MACHINE) return;
  for (const machine of loadConfig().machines ?? []) {
    if (!machine.instance || peerPort(machine.name) === null) continue;
    const { running, idle } = (await postToPeer(machine.name, '/idle-tasks', {})) as {
      running: string[];
      idle: string[];
    };
    for (const id of idle) {
      if (id === shownTaskId || !hasSession(id)) continue;
      detachSession(id);
      detachedPeerSessions.add(id);
    }
    const read = running.some((id) => hasSession(id)) || hasSession(`${CONSOLE_SESSION_ID}@${machine.name}`);
    if (!read && idle.length === running.length) await sleepInstance(machine.name);
  }
}
