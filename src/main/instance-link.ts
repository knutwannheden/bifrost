import { IPC_STREAM } from '../shared/ipc-channels.ts';
import type { Machine, Task } from '../shared/types.ts';
import { claudeConfigRelative } from './claude-paths.ts';
import { loadConfig } from './config.ts';
import { emit } from './event-sink.ts';
import {
  connectPeer,
  IDE,
  peerAsleep,
  peerPort,
  peerTasks,
  postToPeer,
  refreshPeer,
  registerPeer,
  sleepPeer,
} from './peers.ts';
import { getRemoteHost, localClaudeValue, remoteClonePath } from './remote-host.ts';
import { machinesInUse } from './restore-plan.ts';
import { forgetTasks, getTasks, prepareTaskHandover } from './task-service.ts';

/** Whether the named machine runs its own instance, which owns the tasks there. */
export function isInstanceMachine(name: string | undefined): boolean {
  return !!name && (loadConfig().machines ?? []).some((m) => m.name === name && m.instance === true);
}

/**
 * Registers each machine that runs its own instance as a peer, whose connect
 * brings that instance up, copies it the preferences here and has it link
 * back. The tasks still held here for such a machine are handed over.
 */
export function linkInstances(): void {
  for (const machine of loadConfig().machines ?? []) {
    if (!machine.instance) continue;
    registerPeer(machine.name, async (mayStart) => {
      const host = getRemoteHost(machine.name);
      const port = await host.ensureInstance(mayStart);
      await sendPreferences(port, machine);
      // The machine's view of this instance is its own concern, so a failure there leaves this link up.
      await post(port, '/link-back', { name: IDE, port: (await host.connect()).apiPort }).catch((err) =>
        console.warn(`[instances] ${machine.name} did not link back: ${(err as Error).message}`),
      );
      return port;
    });
    // A link that is up was sent the settings as they were when it opened.
    const up = peerPort(machine.name);
    if (up !== null) {
      sendPreferences(up, machine).catch((err) =>
        console.warn(`[instances] ${machine.name} kept its old settings: ${(err as Error).message}`),
      );
    }
    // An adopted session stays with the IDE, which is what joined it.
    const held = getTasks().filter((t) => t.machine === machine.name && !t.adopted);
    // Retried at every start and settings save, so it waits for a machine that is running and an instance that is awake.
    if (held.length > 0 && !peerAsleep(machine.name)) {
      handOver(machine.name, held, false).catch((err) =>
        console.warn(`[instances] ${machine.name} kept none of ${held.length} tasks: ${(err as Error).message}`),
      );
    }
  }
}

/**
 * Links to the instance of each running machine an open task runs on, for that
 * instance's task list, unless Bifrost let go of it while idle. A machine without
 * an instance is connected for a task whose session is joined.
 */
export function connectMachinesInUse(): void {
  for (const name of machinesInUse([...getTasks(), ...peerTasks()])) {
    if (!isInstanceMachine(name) || peerAsleep(name)) continue;
    connectPeer(name, false).catch((err) =>
      console.warn(`[instances] ${name} not linked at start: ${(err as Error).message}`),
    );
  }
}

/** Unlinks the instance of a machine whose tasks are all idle, so the machine may stop, until a task there is opened. */
export async function sleepInstance(name: string): Promise<void> {
  sleepPeer(name);
  emit(IPC_STREAM.TASKS_CHANGED);
  await getRemoteHost(name).unlinkInstance();
}

/** One handover at a time per machine, since each settings save asks for one. */
const handingOver = new Map<string, Promise<void>>();
const retryingHandover = new Set<string>();

/**
 * Hands tasks to the machine's instance, with their repos at the paths they
 * have there, and forgets them here once it has taken them.
 */
export function handOver(machine: string, handed: Task[], mayStart = true): Promise<void> {
  const previous = handingOver.get(machine) ?? Promise.resolve();
  const next = previous
    .catch(() => {})
    .then(() => {
      const still = handed.filter((t) => getTasks().some((held) => held.id === t.id));
      return still.length > 0 ? handOverNow(machine, still, mayStart) : undefined;
    })
    .catch((error: unknown) => {
      if (pendingEpicHandover(machine).length > 0) retryEpicHandover(machine);
      throw error;
    });
  handingOver.set(machine, next);
  return next;
}

async function handOverNow(machine: string, handed: Task[], mayStart: boolean): Promise<void> {
  const info = await getRemoteHost(machine).connectReady(undefined, mayStart);
  await connectPeer(machine, mayStart);
  const repos = loadConfig()
    .repos.filter((r) => handed.some((t) => t.repoId === r.id))
    .map((r) => ({ ...r, path: `${info.home}/${remoteClonePath(r)}` }));
  const ordinary = handed.filter((task) => !task.epic);
  if (ordinary.length > 0) {
    const answer = await postToPeer(machine, '/import-tasks', { tasks: ordinary, repos });
    forgetTasks((answer.ids as string[] | undefined) ?? []);
  }
  const epics = prepareTaskHandover(
    machine,
    handed.filter((task) => task.epic).map((task) => task.id),
  );
  if (epics.length > 0) {
    const { ids } = await postToPeer(machine, '/epic/import', { tasks: epics, repos });
    const confirmed = epics.filter((task) => Array.isArray(ids) && ids.includes(task.id)).map((task) => task.id);
    forgetTasks(confirmed);
    if (confirmed.length !== epics.length) throw new Error('The destination has not confirmed every epic handover');
  }
  await refreshPeer(machine);
}

function pendingEpicHandover(machine: string): Task[] {
  return getTasks().filter((task) => task.machine === machine && task.epic?.handoffPending);
}

function retryEpicHandover(machine: string): void {
  if (retryingHandover.has(machine)) return;
  retryingHandover.add(machine);
  setTimeout(() => {
    retryingHandover.delete(machine);
    if (!isInstanceMachine(machine)) return;
    void handOver(machine, pendingEpicHandover(machine), false).catch((error: Error) =>
      console.warn(`[instances] ${machine} epic handover: ${error.message}`),
    );
  }, 30_000).unref();
}

function sendPreferences(port: number, machine: Machine): Promise<void> {
  const config = loadConfig();
  return post(port, '/preferences', {
    agent: machine.agent ?? config.agent ?? 'claude',
    oneshotAgent: config.oneshotAgent ?? null,
    permissionMode: config.permissionMode,
    agentTeams: config.agentTeams,
    managePermissions: config.managePermissions,
    prompts: config.prompts,
    remoteControlAtStartup: localClaudeValue('remoteControlAtStartup') === true,
    claudeConfigDir: claudeConfigRelative(),
  });
}

async function post(port: number, route: string, body: unknown): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`${route} answered ${res.status}`);
}
