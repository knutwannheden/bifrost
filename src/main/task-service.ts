import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

import { createEpicState } from '../shared/epic.ts';
import { IPC_STREAM } from '../shared/ipc-channels.ts';
import { generateTaskName } from '../shared/name-generator.ts';
import { taskParents } from '../shared/subtasks.ts';
import type { AgentKind, CreateTaskParams, DiffResult, EpicState, Repo, Task } from '../shared/types.ts';
import { startWatching, stopWatching } from './activity-watcher.ts';
import { agentLaunch } from './agents.ts';
import { forgetChangeFeed } from './change-feed-service.ts';
import { claudeConfigDir, claudeConfigDirAt, isSessionStale, transcriptDir } from './claude-paths.ts';
import { lastConversationAt } from './claude-watcher.ts';
import { loadConfig, saveConfig } from './config.ts';
import { handOverConversation, remoteHandOver, switchAgent, transcriptFile } from './conversation-handover.ts';
import { relatedBaseRef, resolveBaseRef } from './diff-service.ts';
import { buildEpicPrompt } from './epic-templates.ts';
import { emit } from './event-sink.ts';
import { handOver, isInstanceMachine } from './instance-link.ts';
import { PLUGIN_DEPLOY_DIR } from './integration-installer.ts';
import { peerTasks } from './peers.ts';
import { cancelTaskRequests, setWorktreePathResolver } from './permission-manager.ts';
import {
  adoptedSessionScript,
  archiveScript,
  diffScript,
  getRemoteHost,
  localClaudeValue,
  machineSession,
  parseScriptOutput,
  type RemoteHost,
  type RemoteInfo,
  remoteClonePath,
  remoteSessionSettings,
  restoreWorktreeScript,
  sessionSetupScript,
  statusScript,
  stopSessionScript,
  worktreeScript,
} from './remote-host.ts';
import { addRepo, matchRepo } from './repo-manager.ts';
import { planRestore } from './restore-plan.ts';
import {
  attachLocalSession,
  claudeArgs,
  claudeEnv,
  createRemoteSession,
  detachSession,
  getSessionName,
  hasSession,
  killSession,
  runningLocalSessions,
} from './session-manager.ts';
import {
  loadTasks,
  saveEpicState,
  saveInterrupted,
  saveTasks,
  saveTurnBoundaries,
  saveTurnBoundary,
} from './task-store.ts';
import { summarizeTask } from './task-summarizer.ts';
import { packTask, unpackScript } from './task-transfer.ts';
import { generateTaskTitle } from './title-generator.ts';
import { writeLocalSession } from './tmux-session.ts';
import {
  cleanupMultiRepoContainer,
  createMultiRepoContainer,
  createWorktree,
  createWorktreeFromPr,
  headBranch,
  inspectWorktree,
  removeWorktree,
  restoreWorktree,
  slugify,
} from './worktree-manager.ts';

// In-memory task list, synced to disk
let tasks: Task[] = [];

// Set by restoreTasks(), used wherever a task starts being watched
let _claudeCallbacks: { onSummary: (taskId: string, summary: string) => void } | null = null;

// Tasks whose sessions are deferred until their tab is activated
const pendingRestore = new Set<string>();

/** Tasks on other machines let go of while idle, whose tabs may still show the session. */
const disconnected = new Set<string>();

export function getTasks(): Task[] {
  return tasks;
}

export function getTask(taskId: string): Task {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) throw new Error(`Task not found: ${taskId}`);
  return task;
}

export function markTurnBoundary(taskId: string, at: number): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return;
  task.lastTurnBoundaryAt = at;
  saveTurnBoundary(taskId, at);
  emit(IPC_STREAM.TASK_TURN_BOUNDARY, taskId, at);
  // A turn of any kind means the task is going again, whatever cut the last one off.
  if (task.interruptedAt != null) clearInterrupted(taskId);
}

export function clearInterrupted(taskId: string): void {
  const task = tasks.find((t) => t.id === taskId);
  if (!task?.interruptedAt) return;
  task.interruptedAt = undefined;
  saveInterrupted([taskId], null);
}

/** Worktree removals still running, so a reopen can wait for its own. */
const cleanups = new Map<string, Promise<void>>();

/**
 * The hooks reach Bifrost only while it runs, so the transcripts supply both
 * the turns taken meanwhile and every task's first position.
 */
function seedTurnBoundaries(loaded: Task[]): void {
  const stamps: Array<[string, number]> = [];
  for (const task of loaded) {
    const at = lastConversationAt(task.worktreePath);
    if (at == null || at <= (task.lastTurnBoundaryAt ?? 0)) continue;
    task.lastTurnBoundaryAt = at;
    stamps.push([task.id, at]);
  }
  saveTurnBoundaries(stamps);
}

export function updateTask(taskId: string, updates: Partial<Task>): Task {
  const idx = tasks.findIndex((t) => t.id === taskId);
  if (idx === -1) throw new Error(`Task not found: ${taskId}`);
  tasks[idx] = { ...tasks[idx], ...updates };
  saveTasks(tasks);
  return tasks[idx];
}

export function updateEpicState(taskId: string, epic: EpicState): Task {
  const idx = tasks.findIndex((task) => task.id === taskId);
  if (idx === -1 || !tasks[idx].epic) throw new Error(`Epic not found: ${taskId}`);
  saveEpicState(taskId, epic);
  const task = { ...tasks[idx], epic };
  tasks[idx] = task;
  emit(IPC_STREAM.TASK_UPDATED, task);
  return task;
}

/**
 * Point each open task at the branch its worktree has checked out. A session
 * that moves to a second branch opens its next PR there, and both the task's
 * PR and its curated outcome are found by branch.
 */
export function refreshTaskBranches(): void {
  const moved: Task[] = [];
  for (const [i, task] of tasks.entries()) {
    if (task.archivedAt || task.machine) continue;
    const branch = headBranch(task.worktreePath);
    if (branch && branch !== task.branch) {
      tasks[i] = { ...task, branch };
      moved.push(tasks[i]);
    }
  }
  if (moved.length === 0) return;
  saveTasks(tasks);
  for (const task of moved) emit(IPC_STREAM.TASK_UPDATED, task);
}

/** Point a task at the worktree its session moved into. */
export function followWorktree(taskId: string, worktreePath: string, reportedBranch?: string): void {
  const task = getTask(taskId);
  if (task.worktreePath === worktreePath) return;
  // Archiving a multi-repo task deletes the directory it records.
  if (loadConfig().repos.some((r: Repo) => r.id === task.repoId && r.multiTaskId)) return;
  const branch = (task.machine ? reportedBranch : headBranch(worktreePath)) ?? task.branch;
  const updated = updateTask(taskId, { worktreePath, branch });
  forgetChangeFeed(taskId);
  if (!task.machine && _claudeCallbacks) startWatching(taskId, worktreePath, _claudeCallbacks, task.sessionId);
  emit(IPC_STREAM.TASK_UPDATED, updated);
}

/**
 * Rename the worktree's branch, returning the new name or null when left alone.
 * HEAD is the source of truth for which branch that is, since it's observed
 * rather than stored. In-place tasks sit on the repo's own checked-out branch,
 * which is never ours to rename.
 */
async function renameWorktreeBranch(task: Task, candidate: string): Promise<string | null> {
  if (task.isExternal || task.inPlace || !candidate) return null;
  const git = async (args: string[]): Promise<string | null> => {
    try {
      const { stdout } = await execFile('git', args, { cwd: task.worktreePath, timeout: 5000 });
      return stdout.trim();
    } catch {
      return null;
    }
  };
  // Fails on a detached HEAD, which has no branch to rename.
  const current = await git(['symbolic-ref', '--short', 'HEAD']);
  if (!current || current === candidate) return null;
  // Branching a worktree off a remote ref inherits tracking from it, so an
  // upstream says nothing about this branch. A remote ref under its own name
  // does; treat an unreadable answer as pushed rather than risk the rename.
  const pushed = await git(['for-each-ref', '--format=%(refname)', `refs/remotes/*/${current}`]);
  if (pushed === null || pushed !== '') return null;
  if (await git(['rev-parse', '--verify', candidate])) return null;
  return (await git(['branch', '-m', current, candidate])) === null ? null : candidate;
}

export async function archiveTaskCore(taskId: string, devSessions?: Map<string, string>): Promise<Task> {
  cancelTaskRequests(taskId);
  const task = getTask(taskId);
  if (devSessions) {
    const devSessionId = devSessions.get(taskId);
    if (devSessionId) {
      killSession(devSessionId);
      devSessions.delete(taskId);
    }
  }
  // Archiving would take the task out of the list its open subtasks are shown under.
  if (openSubtasks(taskId).length > 0) {
    if (task.status === 'running') stopTaskSession(task);
    return updateTask(taskId, { status: 'stopped' });
  }
  stopWatching(taskId);
  if (task.status === 'running') {
    killSession(taskId);
  }
  forgetChangeFeed(taskId);
  const updates: Partial<Task> = { status: 'archived', archivedAt: Date.now() };
  let removal: (() => Promise<void>) | null = null;

  const host = task.adopted ? undefined : remoteHostFor(task);
  if (host) {
    // The branch is read there as the worktree goes, so it is recorded once removal reports it.
    removal = () =>
      host.exec(archiveScript(task.id, task.worktreePath)).then((out) => {
        const branch = parseScriptOutput(out).BRANCH;
        if (branch && branch !== task.branch) updateTask(taskId, { branch });
      });
  } else if (!task.isExternal && !task.machine && fs.existsSync(task.worktreePath)) {
    const config = loadConfig();
    const repo = config.repos.find((r: Repo) => r.id === task.repoId);
    if (repo?.multiTaskId === task.id) {
      // Multi-repo cleanup: remove constituent worktrees, container dir, and container repo
      removal = () => cleanupMultiRepoContainer(task.worktreePath);
      config.repos = config.repos.filter((r: Repo) => r.id !== repo.id);
      saveConfig(config);
    } else if (!task.inPlace && repo) {
      // The branch holds the commits, so reopening builds the worktree back from
      // it — which is why uncommitted work is worth a confirmation and commits
      // are not. A detached HEAD has no branch to build from, so it stays.
      const branch = headBranch(task.worktreePath);
      if (branch) {
        updates.branch = branch;
        removal = () => removeWorktree(repo.path, task.worktreePath);
      }
    }
  }

  const archived = updateTask(taskId, updates);
  if (removal) {
    // Deleting a checkout runs to seconds, and the task is archived either way,
    // so the caller is answered now and reopening waits on this instead.
    const done = removal()
      .catch((err) => console.error(`[archive] could not remove worktree ${task.worktreePath}:`, err))
      .finally(() => {
        if (cleanups.get(taskId) === done) cleanups.delete(taskId);
      });
    cleanups.set(taskId, done);
  }
  return archived;
}

/** Resolve the effective base branch for diff comparison. All local operations, no network. */
export async function resolveBaseBranch(task: Task): Promise<string | undefined> {
  // Wrap with a timeout so we never block the UI indefinitely
  const result = await Promise.race([
    resolveBaseBranchInner(task),
    new Promise<undefined>((resolve) => setTimeout(resolve, 8000)),
  ]);
  return result;
}

async function resolveBaseBranchInner(task: Task): Promise<string | undefined> {
  const repo = loadConfig().repos.find((r: Repo) => r.id === task.repoId);
  const branches = [
    task.baseBranch,
    repo?.defaultBranch,
    await originHead(task.worktreePath),
    'origin/main',
    'origin/master',
  ];
  const base = await relatedBaseRef(
    task.worktreePath,
    branches.filter((b): b is string => !!b),
  );
  return base ?? undefined;
}

async function originHead(worktreePath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile('git', ['symbolic-ref', 'refs/remotes/origin/HEAD'], {
      cwd: worktreePath,
      timeout: 5000,
    });
    return stdout.trim().replace(/^refs\/remotes\//, '') || undefined;
  } catch {
    return undefined;
  }
}

export async function destroyTask(taskId: string): Promise<void> {
  cancelTaskRequests(taskId);
  const task = getTask(taskId);
  stopWatching(taskId);
  if (task.status === 'running') {
    killSession(taskId);
  }
  const host = task.adopted ? undefined : remoteHostFor(task);
  if (host) {
    cleanups.set(
      taskId,
      host
        .exec(archiveScript(task.id, task.worktreePath))
        .then(() => undefined)
        .catch((err) => console.warn(`[delete] ${task.machine}: ${(err as Error).message}`))
        .finally(() => cleanups.delete(taskId)),
    );
  } else if (!task.machine && fs.existsSync(task.worktreePath)) {
    const config = loadConfig();
    const repo = config.repos.find((r: Repo) => r.id === task.repoId);
    if (repo?.multiTaskId === task.id) {
      try {
        await cleanupMultiRepoContainer(task.worktreePath);
      } catch {
        /* best effort */
      }
      config.repos = config.repos.filter((r: Repo) => r.id !== repo.id);
      saveConfig(config);
    } else if (!task.inPlace && repo) {
      // Backgrounded for the same reason as archiving: the row should not wait
      // on a directory delete, and the task is gone from the list either way.
      cleanups.set(
        taskId,
        removeWorktree(repo.path, task.worktreePath)
          .catch(() => {
            /* Worktree may already be removed */
          })
          .finally(() => cleanups.delete(taskId)),
      );
    }
  }
  tasks = tasks.filter((t) => t.id !== taskId);
  saveTasks(tasks);
}

async function createMultiRepoTask(
  params: CreateTaskParams,
  description: Pick<Task, 'epic' | 'summary'>,
  prompt?: string,
): Promise<Task> {
  const config = loadConfig();
  const selectedRepos = params.multiRepoIds!.map((id) => {
    const repo = config.repos.find((r: Repo) => r.id === id);
    if (!repo) throw new Error(`Repo not found: ${id}`);
    return repo;
  });

  const name = params.name || generateTaskName();
  const taskId = randomUUID();
  const taskSlug = slugify(name);

  const { containerPath } = await createMultiRepoContainer(taskSlug, selectedRepos);

  // Register container as a Repo
  const containerRepo: Repo = {
    id: randomUUID(),
    name: taskSlug,
    path: containerPath,
    defaultBranch: 'main',
    multiTaskId: taskId,
  };
  config.repos.push(containerRepo);
  saveConfig(config);

  const task: Task = {
    id: taskId,
    name,
    repoId: containerRepo.id,
    baseBranch: 'main',
    branch: 'main',
    worktreePath: containerPath,
    status: 'running',
    hasUnread: false,
    createdAt: Date.now(),
    ...description,
    ...(params.createdByTaskId ? { createdByTaskId: params.createdByTaskId } : {}),
    ...(params.launch ? { launch: params.launch } : {}),
  };
  startLocalSession(task, prompt ? prompt + creatorCoordinates(params.createdByTaskId, taskId) : undefined);

  tasks.push(task);
  saveTasks(tasks);

  if (!_claudeCallbacks) throw new Error('Tasks not yet restored');
  startWatching(task.id, containerPath, _claudeCallbacks);

  return task;
}

/**
 * The creator a new task is recorded under, and so listed beneath: one that
 * called it a step of its own work. A session on a plugin that does not ask
 * sends no answer, and an epic among them still gets its workers.
 */
export function recordedParent(creatorId: string | undefined, subtask: boolean | undefined): string | undefined {
  if (!creatorId) return undefined;
  if (subtask !== undefined) return subtask ? creatorId : undefined;
  const creator = [...tasks, ...peerTasks()].find((task) => task.id === creatorId);
  return creator?.epic ? creatorId : undefined;
}

/** The tasks listed under this one that are not archived, here or on another machine's instance. */
export function openSubtasks(taskId: string): Task[] {
  const all = [...tasks, ...peerTasks()];
  const parents = taskParents(all);
  return all.filter((task) => parents.get(task.id)?.id === taskId);
}

/**
 * Tells a new task how to reach whoever asked for it, which it otherwise has
 * no way to learn, and names the task's own id alongside so the two are not
 * confused. Composed here so it reaches the session's first prompt
 * without landing in the task's summary, which is shown and searched.
 */
function creatorCoordinates(createdByTaskId: string | undefined, taskId: string, machine?: string): string {
  if (!createdByTaskId) return '';
  // SendMessage reaches only sessions on the machine it is sent from, and a creator held by another instance runs elsewhere.
  const creator = tasks.find((t) => t.id === createdByTaskId);
  if (creator?.epic || (!creator && peerTasks().some((t) => t.id === createdByTaskId && t.epic))) {
    return (
      `\n\n---\nThis task is Bifrost task ${taskId}. Epic ${createdByTaskId} created it. ` +
      `Use message_task with taskId ${createdByTaskId} for questions and handoffs.`
    );
  }
  if (!creator || creator.machine !== machine) return '';
  const sessionName = getSessionName(createdByTaskId);
  if (!sessionName) return '';
  return (
    `\n\n---\nThis task is Bifrost task ${taskId}. Bifrost's task tools act on it whenever taskId is omitted, ` +
    'so leave taskId out to act on this task.\n' +
    `Bifrost task ${createdByTaskId} is a different task: it created this one, and it is running and reachable. ` +
    `To report back, ask a question, or hand results over, use the built-in SendMessage tool with to: "${sessionName}". ` +
    'If that no longer reaches it, find_task on that id reports the name it is reachable by.'
  );
}

/** The task holding a working directory, which only one may do at a time. */
function activeTaskAt(worktreePath: string): Task | undefined {
  return tasks.find((t) => t.status !== 'archived' && t.worktreePath === worktreePath);
}

/** The repo a task runs against, with the worktree it was handed when it has one. */
export interface TaskTarget {
  repo: Repo;
  adopted?: { worktreePath: string; branch: string | null };
}

/**
 * The repo and worktree a caller's arguments name, adding a repo Bifrost does
 * not have yet. Arguments naming no repo, or a worktree another task holds,
 * throw here.
 */
export async function resolveTaskTarget(params: CreateTaskParams): Promise<TaskTarget> {
  const config = loadConfig();

  // A worktree names the repo it belongs to, so it settles the repo whatever
  // else the caller passed.
  const adopted = params.worktreePath ? await inspectWorktree(params.worktreePath) : undefined;
  const input = adopted?.repoPath ?? params.repoPath;

  let repo: Repo | undefined;
  if (input) {
    repo = matchRepo(config.repos, input) ?? undefined;
    if (!repo) {
      repo = await addRepo({ type: 'local', path: input });
      config.repos.push(repo);
      saveConfig(config);
      emit(IPC_STREAM.REPOS_CHANGED, config.repos);
    }
  } else {
    repo = config.repos.find((r: Repo) => r.id === params.repoId);
  }
  if (!repo) throw new Error(`Repo not found: ${params.repoId ?? input}`);

  if (params.machine) {
    getRemoteHost(params.machine);
    if (adopted || params.inPlace || params.prInfo) {
      throw new Error('A task on another machine starts from a fresh worktree there');
    }
  }

  if (adopted) {
    const conflict = activeTaskAt(adopted.worktreePath);
    if (conflict) {
      throw new Error(`An active task "${conflict.name}" already uses ${adopted.worktreePath}`);
    }
  }

  return { repo, adopted };
}

export async function createTaskCore(params: CreateTaskParams, target?: TaskTarget): Promise<Task> {
  const epic = params.epic === undefined ? undefined : createEpicState(params.epic);
  const prompt = epic ? buildEpicPrompt(epic) : params.prompt;
  const description = epic ? { epic, summary: epic.goal } : prompt ? { summary: prompt } : {};
  if (params.multiRepoIds?.length) {
    return createMultiRepoTask(params, description, prompt);
  }

  const { repo, adopted } = target ?? (await resolveTaskTarget(params));
  if (params.machine) {
    const task = await createRemoteTask(params, repo, params.machine, description, prompt);
    if (isInstanceMachine(params.machine)) await handOverOrKeep(params.machine, task);
    return currentEpicTask(task);
  }

  // An adopted worktree's branch says what the work is.
  const name = params.branchName || params.name || adopted?.branch || generateTaskName();

  let worktreePath: string;
  let baseBranch = repo.defaultBranch;
  if (params.branch) {
    // Verify the requested branch/ref exists in the target repo before using it
    try {
      await execFile('git', ['rev-parse', '--verify', params.branch], { cwd: repo.path, timeout: 5000 });
      baseBranch = params.branch;
    } catch {
      console.warn(`[create-task] ref "${params.branch}" not found in ${repo.path}, using ${baseBranch}`);
    }
  }
  let inPlace = false;

  let taskBranch: string | undefined;
  if (adopted) {
    worktreePath = adopted.worktreePath;
    taskBranch = adopted.branch ?? undefined;
    // Archiving may not remove the repo's primary checkout, and a path can name
    // it as readily as any other worktree.
    inPlace = adopted.worktreePath === repo.path;
  } else if (params.inPlace) {
    const conflict = activeTaskAt(repo.path);
    if (conflict) {
      throw new Error(`An active task "${conflict.name}" already uses the main worktree for this repo`);
    }
    worktreePath = repo.path;
    const { stdout } = await execFile('git', ['symbolic-ref', '--short', 'HEAD'], { cwd: repo.path, timeout: 5000 });
    baseBranch = stdout.trim();
    inPlace = true;
    taskBranch = baseBranch;
  } else {
    if (params.prInfo) {
      const created = await createWorktreeFromPr(repo.path, name, params.prInfo);
      worktreePath = created.worktreePath;
      taskBranch = created.branch;
    } else {
      const created = await createWorktree(repo.path, name, baseBranch, params.branchName);
      worktreePath = created.worktreePath;
      taskBranch = created.branch;
      // Record the ref the worktree actually forked from, so a diff compares
      // against that rather than a local branch that shares its name.
      baseBranch = created.baseRef;
    }
  }

  const taskId = randomUUID();
  const task: Task = {
    id: taskId,
    name,
    repoId: repo.id,
    baseBranch,
    ...(taskBranch ? { branch: taskBranch } : {}),
    worktreePath,
    status: 'running',
    hasUnread: false,
    createdAt: Date.now(),
    ...(inPlace && { inPlace: true }),
    ...description,
    ...(params.createdByTaskId ? { createdByTaskId: params.createdByTaskId } : {}),
    ...(params.launch ? { launch: params.launch } : {}),
  };
  startLocalSession(task, prompt ? prompt + creatorCoordinates(params.createdByTaskId, taskId) : undefined);

  tasks.push(task);
  saveTasks(tasks);

  if (!_claudeCallbacks) throw new Error('Tasks not yet restored');
  startWatching(task.id, worktreePath, _claudeCallbacks);

  return task;
}

/** A first clone of a large repo runs to minutes. */
const CLONE_TIMEOUT_MS = 30 * 60_000;

/** The machine a task runs on, or null for this one and for a machine since removed from the settings. */
function remoteHostFor(task: Task): RemoteHost | null {
  if (!task.machine) return null;
  try {
    return getRemoteHost(task.machine);
  } catch (err) {
    console.warn(`[remote] task ${task.id}: ${(err as Error).message}`);
    return null;
  }
}

/** Whether the conversation the task's session id names can no longer be resumed. */
function conversationGone(task: Task, worktreePath: string): boolean {
  const agent = task.agent ?? 'claude';
  if (agent === 'claude') return isSessionStale(worktreePath, task.sessionId);
  return !task.sessionId || !transcriptFile(agent, task.sessionId);
}

/** The agent sessions on a machine run: its own setting, else this machine's. */
function agentOn(machine?: string): AgentKind {
  const config = loadConfig();
  return (machine && config.machines?.find((m) => m.name === machine)?.agent) || config.agent || 'claude';
}

function agentFor(task: Task): AgentKind {
  return task.launch?.agent ?? agentOn(task.machine);
}

/** switchAgent, applied to the task and its record in the list. */
function adoptAgent(
  task: Task,
  agent: AgentKind,
  handOver: (was: AgentKind, sessionId: string) => string | undefined,
  running = false,
) {
  const { changes, prompt } = switchAgent(task, agent, handOver, running);
  if (Object.keys(changes).length === 0) return prompt;
  Object.assign(task, changes);
  if (tasks.some((t) => t.id === task.id)) updateTask(task.id, changes);
  return prompt;
}

/**
 * Writes the session files of a task on this machine with the settings as
 * they are now, then joins its tmux session or starts it.
 */
function startLocalSession(task: Task, prompt?: string): void {
  const config = loadConfig();
  const carried = adoptAgent(
    task,
    agentFor(task),
    (was, id) => handOverConversation(task.id, was, id),
    runningLocalSessions().has(task.id),
  );
  const agent = task.agent ?? 'claude';
  const launch = {
    taskId: task.id,
    name: task.name,
    permissionMode: config.permissionMode,
    agentTeams: config.agentTeams,
    model: task.launch?.model,
    effort: task.launch?.effort,
  };
  const machine = machineSession(config.permissionMode, config.remoteControlAtStartup === true);
  const claude = {
    args: [...claudeArgs(launch, machine.settings), ...machine.args],
    env: { ...claudeEnv(launch), ...machine.env },
  };
  const home = os.homedir();
  const other =
    agent === 'claude'
      ? claude
      : agentLaunch(
          agent,
          config.permissionMode,
          { pluginDir: process.env.BIFROST_PLUGIN_DIR ?? PLUGIN_DEPLOY_DIR, claudeDir: claudeConfigDir() },
          task.launch,
        );
  writeLocalSession({
    home,
    taskId: task.id,
    worktreePath: task.worktreePath,
    agent,
    sessionId: task.sessionId ?? '',
    args: other.args,
    env: { ...claude.env, ...other.env },
    prompt: prompt ?? carried,
  });
  attachLocalSession(task.id, { name: task.name, taskId: task.id });
}

/** Ends a task's session. On another machine the script also ends a tmux session no stream reads. */
export function stopTaskSession(task: Task): void {
  killSession(task.id);
  if (task.adopted) return;
  remoteHostFor(task)
    ?.exec(stopSessionScript(task.id))
    .catch((err) => console.warn(`[remote] could not stop ${task.id}: ${(err as Error).message}`));
}

async function localGitConfig(repoPath: string, key: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFile('git', ['config', key], { cwd: repoPath, timeout: 5000 });
    return stdout.trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Creates a task on another machine, in a worktree of a clone made there from
 * the repo's origin. Commits there carry the identity this repo commits with here.
 */
async function createRemoteTask(
  params: CreateTaskParams,
  repo: Repo,
  machine: string,
  description: Pick<Task, 'epic' | 'summary'>,
  prompt?: string,
): Promise<Task> {
  const host = getRemoteHost(machine);
  const info = await host.connectReady(params.launch?.agent ?? agentOn(machine));
  let url: string;
  try {
    ({ stdout: url } = await execFile('git', ['remote', 'get-url', 'origin'], { cwd: repo.path, timeout: 5000 }));
  } catch {
    throw new Error(`${repo.name} has no origin remote for ${machine} to clone from`);
  }
  const name = params.branchName || params.name || generateTaskName();
  const created = parseScriptOutput(
    await host.exec(
      worktreeScript({
        clonePath: remoteClonePath(repo),
        url: url.trim(),
        baseBranch: params.branch ?? repo.defaultBranch,
        branchName: params.branchName ?? slugify(name),
        slug: slugify(name),
        gitName: await localGitConfig(repo.path, 'user.name'),
        gitEmail: await localGitConfig(repo.path, 'user.email'),
      }),
      CLONE_TIMEOUT_MS,
    ),
  );
  if (!created.WORKTREE) throw new Error(`Could not create a worktree on ${machine}`);

  const taskId = randomUUID();
  const task: Task = {
    id: taskId,
    name,
    repoId: repo.id,
    machine,
    baseBranch: created.BASE,
    branch: created.BRANCH,
    worktreePath: created.WORKTREE,
    status: 'running',
    hasUnread: false,
    createdAt: Date.now(),
    ...description,
    ...(params.createdByTaskId ? { createdByTaskId: params.createdByTaskId } : {}),
    ...(params.launch ? { launch: params.launch } : {}),
  };
  const initialPrompt = prompt ? prompt + creatorCoordinates(params.createdByTaskId, taskId, machine) : undefined;
  // Kept on the task, since the instance it may be handed to learns it from the record.
  Object.assign(task, await writeRemoteSession(task, host, info, initialPrompt));

  tasks.push(task);
  saveTasks(tasks);
  startRemoteSession(task);
  return task;
}

/**
 * Writes the scripts the task's session starts from, with the settings as they
 * are now, and returns what the task's record becomes once they are written.
 */
async function writeRemoteSession(
  task: Task,
  host: RemoteHost,
  info: RemoteInfo,
  prompt?: string,
): Promise<Partial<Task>> {
  const agent = agentFor(task);
  if (agent !== 'claude' && !info.pluginDir) {
    throw new Error(`Bifrost's plugin is not on ${task.machine}, which ${agent} sessions need`);
  }
  const { changes, prompt: carried } = switchAgent(task, agent, remoteHandOver);
  const sessionId = 'sessionId' in changes ? changes.sessionId : task.sessionId;
  const config = loadConfig();
  const launch = {
    taskId: task.id,
    name: task.name,
    permissionMode: config.permissionMode,
    agentTeams: config.agentTeams,
    model: task.launch?.model,
    effort: task.launch?.effort,
  };
  // The port is left to the file each connection rewrites, which follows Bifrost to a new port while tmux lives on.
  const env = { ...claudeEnv(launch), BIFROST_MACHINE: task.machine ?? '' };
  let args = [
    ...claudeArgs(
      launch,
      remoteSessionSettings(config.permissionMode, localClaudeValue('remoteControlAtStartup') === true),
    ),
    ...(info.pluginDir ? ['--plugin-dir', info.pluginDir] : []),
  ];
  if (agent !== 'claude' && info.pluginDir) {
    const other = agentLaunch(
      agent,
      config.permissionMode,
      { pluginDir: info.pluginDir, claudeDir: claudeConfigDirAt(info.home) ?? `${info.home}/.claude` },
      task.launch,
    );
    args = other.args;
    Object.assign(env, other.env);
  }
  await host.exec(
    sessionSetupScript({
      home: info.home,
      taskId: task.id,
      worktreePath: task.worktreePath,
      agent,
      sessionId: sessionId ?? '',
      args,
      env,
      prompt: prompt ?? carried,
    }),
  );
  return changes;
}

function startRemoteSession(task: Task, options: { mayStart?: boolean; redraw?: boolean } = {}): void {
  if (!task.machine) throw new Error(`Task ${task.id} runs on this machine`);
  createRemoteSession(task.id, getRemoteHost(task.machine), {
    ...options,
    name: task.name,
    // Given up on, the session waits for its tab to be opened again, as after a restart.
    onGiveUp: () => pendingRestore.add(task.id),
    adopted: task.adopted,
    // Its agent carries none of Bifrost's hooks, so the pane's output stands in for its turns.
    ...(task.adopted ? { onActivity: () => markTurnBoundary(task.id, Date.now()) } : {}),
  });
}

async function reopenRemoteTask(task: Task): Promise<Task> {
  const host = getRemoteHost(task.machine ?? '');
  if (task.adopted) {
    await host.exec(adoptedSessionScript(task.adopted));
    startRemoteSession(task);
    return updateTask(task.id, { status: 'running', hasUnread: false, archivedAt: undefined });
  }
  const info = await host.connectReady(agentFor(task));
  if (task.branch) await host.exec(restoreWorktreeScript(task.worktreePath, task.branch));
  const changes = await writeRemoteSession(task, host, info);
  startRemoteSession(task);
  return updateTask(task.id, { ...changes, status: 'running', hasUnread: false, archivedAt: undefined });
}

/**
 * Moves a task from this machine to another, with its branch, its staged and
 * unstaged changes, and its conversation. The local worktree goes once the task
 * runs there, keeping its branch as archiving does, unless it holds untracked
 * files, which do not travel.
 */
export async function transferTaskCore(taskId: string, machine: string): Promise<Task> {
  const task = getTask(taskId);
  if (task.machine) throw new Error(`"${task.name}" already runs on ${task.machine}`);
  if (task.isExternal || task.inPlace) throw new Error('Only a task in a worktree of its own can be moved');
  const repo = loadConfig().repos.find((r: Repo) => r.id === task.repoId);
  if (!repo || repo.multiTaskId) throw new Error('Only a task in a single repo can be moved');
  const branch = headBranch(task.worktreePath);
  if (!branch) throw new Error('A detached HEAD has no branch to move');
  const baseRef = await resolveBaseRef(task.worktreePath, task.baseBranch);
  if (!baseRef) throw new Error(`Cannot find ${task.baseBranch} to move the branch against`);
  let url: string;
  try {
    ({ stdout: url } = await execFile('git', ['remote', 'get-url', 'origin'], { cwd: repo.path, timeout: 5000 }));
  } catch {
    throw new Error(`${repo.name} has no origin remote for ${machine} to clone from`);
  }
  const host = getRemoteHost(machine);
  const info = await host.connectReady(agentFor({ ...task, machine }));

  const slug = path.basename(task.worktreePath);
  const clonePath = remoteClonePath(repo);
  const remoteWorktree = `${info.home}/${clonePath}/.worktrees/${slug}`;
  const transcript = task.sessionId ? path.join(transcriptDir(task.worktreePath), `${task.sessionId}.jsonl`) : null;
  const dropDir = `.bifrost/transfer/${task.id}`;

  // The conversation is copied whole, so the session stops first and nothing writes to it meanwhile.
  const wasRunning = hasSession(taskId);
  cancelTaskRequests(taskId);
  stopWatching(taskId);
  killSession(taskId);
  const pack = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-transfer-'));
  let moved: Task;
  let switched: Partial<Task>;
  try {
    packTask(
      {
        worktreePath: task.worktreePath,
        baseRef,
        transcript: transcript && fs.existsSync(transcript) ? transcript : null,
        rewrites: [
          [task.worktreePath, remoteWorktree],
          [os.homedir(), info.home],
        ],
      },
      pack,
    );
    await host.upload(pack, dropDir);
    const out = parseScriptOutput(
      await host.exec(
        unpackScript({
          clonePath,
          url: url.trim(),
          baseBranch: baseRef.slice(baseRef.indexOf('/') + 1),
          branchName: branch,
          slug,
          gitName: await localGitConfig(repo.path, 'user.name'),
          gitEmail: await localGitConfig(repo.path, 'user.email'),
          dropDir,
          sessionId: task.sessionId ?? '',
        }),
        CLONE_TIMEOUT_MS,
      ),
    );
    if (!out.WORKTREE) throw new Error(`${machine} did not report the moved worktree`);
    moved = {
      ...task,
      machine,
      worktreePath: out.WORKTREE,
      branch: out.BRANCH,
      baseBranch: out.BASE,
      status: 'running',
    };
    switched = await writeRemoteSession(moved, host, info);
  } catch (err) {
    // Nothing here has changed yet, so the task carries on where it was.
    if (wasRunning) restoreTaskSession(taskId);
    throw err;
  } finally {
    fs.rmSync(pack, { recursive: true, force: true });
  }

  const updated = updateTask(taskId, {
    ...switched,
    machine,
    worktreePath: moved.worktreePath,
    branch: moved.branch,
    baseBranch: moved.baseBranch,
    status: 'running',
  });
  startRemoteSession(updated);
  emit(IPC_STREAM.TASK_UPDATED, updated);
  if (isInstanceMachine(machine)) await handOverOrKeep(machine, updated);

  const { stdout: untracked } = await execFile('git', ['ls-files', '--others', '--exclude-standard'], {
    cwd: task.worktreePath,
    timeout: 10000,
  });
  if (untracked.trim()) {
    const files = untracked.trim().split('\n');
    emit(
      IPC_STREAM.TOAST,
      `Kept ${task.worktreePath} here: ${files.length} untracked file${files.length === 1 ? '' : 's'} did not move`,
      8000,
    );
  } else {
    removeWorktree(repo.path, task.worktreePath).catch((err) =>
      console.error(`[transfer] could not remove ${task.worktreePath}:`, err),
    );
  }
  return currentEpicTask(updated);
}

/** The working diff of a task on another machine, or against its base for scope 'all'. */
export async function getRemoteDiff(task: Task, scope: 'working' | 'all' = 'working'): Promise<DiffResult> {
  const host = remoteHostFor(task);
  if (!host) return { worktreePath: task.worktreePath, diff: '' };
  const diff = await host.exec(diffScript(task.worktreePath, scope === 'all' ? task.baseBranch : undefined));
  return { worktreePath: task.worktreePath, diff };
}

/** Unreadable counts as clean, matching the local check, so a failed answer never blocks an archive. */
export async function isRemoteWorktreeDirty(task: Task): Promise<boolean> {
  try {
    return ((await remoteHostFor(task)?.exec(statusScript(task.worktreePath))) ?? '').trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Opens a tmux session something else started on a machine as a task, whose
 * tab joins it. A task already open on that session is answered instead, moved to the directory given.
 */
export async function adoptSessionCore(params: {
  machine: string;
  socket: string;
  session: string;
  name?: string;
  agent?: AgentKind;
  directory?: string;
}): Promise<Task> {
  const { machine, socket, session, directory } = params;
  let open = tasks.find(
    (t) =>
      t.status !== 'archived' && t.machine === machine && t.adopted?.socket === socket && t.adopted.session === session,
  );
  const adopted = { socket, session };
  if (open && directory) {
    const { CWD, BASE } = parseScriptOutput(
      await getRemoteHost(machine).exec(adoptedSessionScript(adopted, directory)),
    );
    open = updateTask(open.id, { worktreePath: CWD, baseBranch: BASE ?? '' });
    emit(IPC_STREAM.TASK_UPDATED, open);
  }
  if (open) return open.status === 'running' ? open : reopenTaskCore(open.id);
  const { CWD, BASE } = parseScriptOutput(await getRemoteHost(machine).exec(adoptedSessionScript(adopted, directory)));
  const task: Task = {
    id: randomUUID(),
    name: params.name || `${session} on ${machine}`,
    repoId: '',
    machine,
    baseBranch: BASE ?? '',
    worktreePath: CWD,
    status: 'running',
    hasUnread: false,
    createdAt: Date.now(),
    isExternal: true,
    adopted,
    ...(params.agent ? { agent: params.agent } : {}),
  };
  tasks.push(task);
  saveTasks(tasks);
  emit(IPC_STREAM.TASK_CREATED, task);
  startRemoteSession(task);
  return task;
}

/** Check if a task needs session restoration (deferred on startup). */
export function isPendingRestore(taskId: string): boolean {
  return pendingRestore.has(taskId);
}

/**
 * Why a prompt to the task waits for wake_task: no session of it on another
 * machine is read, and joining one can start that machine.
 */
export function connectRefusal(taskId: string): string | null {
  const task = tasks.find((t) => t.id === taskId);
  if (!task?.machine || !pendingRestore.has(taskId)) return null;
  return `Bifrost is not connected to "${task.name}" on ${task.machine}, since it went idle or Bifrost restarted. Call wake_task first to reconnect, which starts the machine again if it has stopped.`;
}

/** Stops reading an idle session on another machine until it is asked for again, so the machine may stop. */
export function disconnectSession(taskId: string): void {
  detachSession(taskId);
  pendingRestore.add(taskId);
  disconnected.add(taskId);
}

/** mayStart is false when Bifrost rejoins the session on its own, which a stopped machine refuses. */
export function restoreTaskSession(taskId: string, options: { mayStart?: boolean } = {}): void {
  pendingRestore.delete(taskId);
  const task = getTask(taskId);
  if (task.machine) {
    startRemoteSession(task, { ...options, redraw: disconnected.delete(taskId) });
    return;
  }
  startLocalSession(task);

  if (!_claudeCallbacks) throw new Error('Tasks not yet restored');
  startWatching(taskId, task.worktreePath, _claudeCallbacks, task.sessionId);
}

/** Reopens under way, which a second call for the same task joins. */
const reopening = new Map<string, Promise<Task>>();

/** Bring an archived or stopped task back: worktree, session and watcher. */
export function reopenTaskCore(taskId: string): Promise<Task> {
  const running = reopening.get(taskId);
  if (running) return running;
  const reopen = reopenTask(taskId).finally(() => reopening.delete(taskId));
  reopening.set(taskId, reopen);
  return reopen;
}

async function reopenTask(taskId: string): Promise<Task> {
  await cleanups.get(taskId);
  const task = getTask(taskId);

  // Multi-repo tasks cannot be reopened (container is deleted on archive)
  const multiRepoGuardConfig = loadConfig();
  const multiRepoGuardRepo = multiRepoGuardConfig.repos.find((r: Repo) => r.id === task.repoId);
  if (multiRepoGuardRepo?.multiTaskId) {
    throw new Error('Multi-repo tasks cannot be reopened after archiving');
  }
  if (task.machine) return reopenRemoteTask(task);

  const worktreePath = task.worktreePath;
  let branch = task.branch;

  // Restore worktree from branch if it was removed during archive
  if (!fs.existsSync(worktreePath)) {
    if (task.isExternal || task.inPlace) {
      throw new Error(`Directory no longer exists: ${worktreePath}`);
    }
    const config = loadConfig();
    const repo = config.repos.find((r: Repo) => r.id === task.repoId);
    if (!repo) throw new Error(`Repo not found: ${task.repoId}`);
    // The transcript is filed under the worktree's path, so the conversation resumes only there.
    await restoreWorktree(repo.path, worktreePath, task.branch ?? slugify(task.name));
  }

  // Re-detect current branch for in-place tasks (user may have switched)
  if (task.inPlace) {
    try {
      const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: worktreePath });
      branch = stdout.trim();
    } catch {
      // ignore — keep existing branch
    }
  }

  // Check if stored sessionId is stale; if so, clear it so user can select a session
  let resumeSessionId = task.sessionId;
  if (resumeSessionId && conversationGone(task, worktreePath)) {
    resumeSessionId = undefined;
    updateTask(taskId, { sessionId: undefined });
  }

  startLocalSession({ ...task, worktreePath, sessionId: resumeSessionId });

  if (!_claudeCallbacks) throw new Error('Tasks not yet restored');
  startWatching(taskId, worktreePath, _claudeCallbacks, resumeSessionId);

  return updateTask(taskId, {
    worktreePath,
    branch,
    status: 'running',
    hasUnread: false,
    archivedAt: undefined,
  });
}

/** Loads the task list, and brings back the sessions of the tasks that were running. */
export function restoreTasks(): void {
  const persisted = loadTasks();
  seedTurnBoundaries(persisted);
  const tasksToRestore = persisted.filter((t) => t.status === 'running');

  tasks = persisted.map((t) => (t.status === 'running' ? { ...t, status: 'stopped' as const } : t));

  setWorktreePathResolver((taskId) => getTask(taskId).worktreePath);

  _claudeCallbacks = { onSummary: saveSummary };

  const plan = planRestore(
    tasksToRestore,
    runningLocalSessions(),
    (task) => conversationGone(task, task.worktreePath),
    fs.existsSync,
  );
  const dropped = new Set(plan.dropSessionId);
  for (const id of [...plan.join, ...plan.defer]) {
    const idx = tasks.findIndex((t) => t.id === id);
    if (idx === -1) continue;
    tasks[idx] = {
      ...tasks[idx],
      status: 'running',
      hasUnread: false,
      ...(dropped.has(id) ? { sessionId: undefined } : {}),
    };
  }
  for (const id of plan.defer) pendingRestore.add(id);
  saveTasks(tasks);
  // Joined at once, so a session that ran on without Bifrost has its name and activity known.
  for (const id of plan.join) {
    try {
      restoreTaskSession(id);
    } catch (err) {
      console.error(`[ipc] Failed to rejoin task ${id}:`, err);
      updateTask(id, { status: 'error' });
    }
  }
  // A machine that stopped refuses the join, and its task waits for its tab again.
  for (const id of plan.rejoinIfRunning) {
    try {
      restoreTaskSession(id, { mayStart: false });
    } catch (err) {
      console.error(`[ipc] Failed to rejoin task ${id}:`, err);
    }
  }
}

/**
 * Takes over tasks another instance hands this one, keyed by id. A task already
 * here keeps the record it has, which may be newer than the one handed over. A
 * running task joins its session when that still runs, and otherwise waits for
 * its tab, as after a restart.
 */
export function importTasks(handed: Task[], repos: Repo[]): string[] {
  const config = loadConfig();
  const byId = new Map(config.repos.map((r) => [r.id, r]));
  for (const repo of repos) byId.set(repo.id, { ...byId.get(repo.id), ...repo });
  saveConfig({ ...config, repos: [...byId.values()] });

  const existing = new Set(tasks.map((task) => task.id));
  const fresh = handed.filter((task) => {
    if (existing.has(task.id)) return false;
    existing.add(task.id);
    return true;
  });
  const imported = [...tasks, ...fresh.map((task) => ({ ...task, machine: undefined, unreachable: undefined }))];
  saveTasks(imported);
  tasks = imported;

  const running = runningLocalSessions();
  for (const task of fresh) {
    if (task.status !== 'running' || hasSession(task.id)) continue;
    if (!running.has(task.id)) {
      pendingRestore.add(task.id);
      continue;
    }
    try {
      restoreTaskSession(task.id);
    } catch (err) {
      console.error(`[tasks] Failed to join handed-over task ${task.id}:`, err);
      updateTask(task.id, { status: 'error' });
    }
  }
  return handed.map((t) => t.id);
}

export function prepareTaskHandover(machine: string, taskIds: string[]): Task[] {
  const selected = new Set(taskIds);
  const transferred = (task: Task) => selected.has(task.id) && task.machine === machine;
  const freeze = tasks.filter((task) => transferred(task) && task.epic && !task.epic.handoffPending);
  if (freeze.length > 0) {
    const frozenIds = new Set(freeze.map((task) => task.id));
    const updated = tasks.map(
      (task): Task =>
        task.epic && frozenIds.has(task.id) ? { ...task, epic: { ...task.epic, handoffPending: true } } : task,
    );
    // Once the recipient may have imported the snapshot, the sender cannot safely resume writing.
    saveTasks(updated);
    tasks = updated;
    for (const id of frozenIds) emit(IPC_STREAM.TASK_UPDATED, getTask(id));
  }
  return tasks.filter(transferred).map((task) => {
    if (!task.epic?.handoffPending) return task;
    const { handoffPending: _pending, ...epic } = task.epic;
    return { ...task, epic };
  });
}

/** Drops tasks that another instance now owns, leaving their worktrees and sessions as they are. */
export function forgetTasks(ids: string[]): void {
  const gone = new Set(ids);
  tasks = tasks.filter((t) => !gone.has(t.id));
  for (const id of ids) pendingRestore.delete(id);
  saveTasks(tasks);
}

/** A task that could not be handed over stays here, working as before, and the next start hands it over. */
async function handOverOrKeep(machine: string, task: Task): Promise<void> {
  await handOver(machine, [task]).catch((err) =>
    console.warn(`[instances] ${task.id} stays here for now: ${(err as Error).message}`),
  );
}

function currentEpicTask(task: Task): Task {
  if (!task.epic) return task;
  return tasks.find(({ id }) => id === task.id) ?? peerTasks().find(({ id }) => id === task.id) ?? task;
}

function saveSummary(taskId: string, summary: string): void {
  try {
    updateTask(taskId, { summary });
    emit(IPC_STREAM.TASK_SUMMARY, taskId, summary);
  } catch {
    /* task may have been deleted */
  }
}

/**
 * Summarizes a Copilot or Codex task as its turn ends. Claude's are summarized
 * as its transcript grows, which the Claude watcher sees. A task on another
 * machine has its transcript there. Reading the transcript waits for the hook
 * that ended the turn to be answered.
 */
export function summarizeAfterTurn(task: Task): void {
  if (!task.agent || task.agent === 'claude' || task.machine) return;
  setImmediate(() => {
    summarizeTask(task)
      .then((summary) => {
        if (summary) saveSummary(task.id, summary);
      })
      .catch(() => {
        /* a task without a summary is the same task */
      });
  });
}

export function reorderTasks(taskIds: string[]): void {
  const idSet = new Set(taskIds);
  const reordered = taskIds.map((id) => tasks.find((t) => t.id === id)!).filter(Boolean);
  let ri = 0;
  tasks = tasks.map((t) => (idSet.has(t.id) ? reordered[ri++] : t));
  saveTasks(tasks);
}

export async function regenerateTaskTitleCore(
  taskId: string,
): Promise<{ task: Task; renamedBranch: string | null } | null> {
  const task = getTask(taskId);
  const generated = await generateTaskTitle(task);
  if (!generated) return null;

  const renamedBranch = await renameWorktreeBranch(task, generated.branch);
  return {
    task: updateTask(taskId, {
      name: generated.title,
      summary: generated.description,
      ...(renamedBranch ? { branch: renamedBranch } : {}),
    }),
    renamedBranch,
  };
}

/** Takes a Claude session started outside Bifrost on as a task, in the directory it ran in. */
export async function resumeClaudeSessionCore(externalSessionId: string, cwd: string): Promise<Task> {
  const claudeCallbacks = _claudeCallbacks;
  if (!claudeCallbacks) throw new Error('Tasks not yet restored');
  if (!fs.existsSync(cwd)) {
    throw new Error(`Directory no longer exists: ${cwd}`);
  }

  const taskId = randomUUID();
  const name = path.basename(cwd);

  const config = loadConfig();
  const matchedRepo = config.repos.find((r: Repo) => cwd === r.path || cwd.startsWith(`${r.path}/`));
  let branch = '';
  if (matchedRepo) {
    try {
      const { stdout } = await execFile('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd });
      branch = stdout.trim();
    } catch {
      // ignore
    }
  }

  const task: Task = {
    id: taskId,
    name,
    repoId: matchedRepo?.id ?? '',
    baseBranch: branch,
    branch,
    worktreePath: cwd,
    sessionId: externalSessionId,
    status: 'running',
    hasUnread: false,
    createdAt: Date.now(),
    isExternal: !matchedRepo,
  };
  startLocalSession(task);

  tasks.push(task);
  saveTasks(tasks);

  startWatching(taskId, cwd, claudeCallbacks, externalSessionId);

  return task;
}
