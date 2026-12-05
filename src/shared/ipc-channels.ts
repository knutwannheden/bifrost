import type {
  ActivityEntry,
  AddRepoParams,
  BifrostConfig,
  CaptureContextParams,
  ClaudeAccount,
  ClaudeSession,
  CreateTaskParams,
  CuratorState,
  DiffResult,
  DiffStats,
  DiskReclaimResult,
  DiskReclaimScan,
  FeedItem,
  GitLogEntry,
  Note,
  PermissionDecision,
  PermissionPromptData,
  PrInfo,
  RecentRepo,
  Repo,
  SessionMetricsResult,
  SessionState,
  StatsData,
  Task,
  TaskCuration,
  TaskOutcome,
  TaskPr,
  TokenUsageResult,
} from './types.ts';
import type { Remapped, Staleness, Walkthrough, WalkthroughProgress } from './walkthrough.ts';

// Request-response channels (invoke/handle)
export const IPC = {
  // Config
  LOAD_CONFIG: 'config:load',
  SAVE_CONFIG: 'config:save',
  SET_IDE: 'config:set-ide',

  // Repos
  ADD_REPO: 'repo:add',
  REMOVE_REPO: 'repo:remove',
  LIST_REPOS: 'repo:list',
  GET_REPO_BRANCHES: 'repo:branches',
  GET_CURRENT_BRANCH: 'repo:current-branch',
  GET_RECENT_REPOS: 'repo:recent',

  // Tasks
  CREATE_TASK: 'task:create',
  EPIC_TEMPLATES: 'epic:templates',
  EPIC_CHECK_IN: 'epic:check-in',
  CLOSE_TASK: 'task:close',
  STOP_TASK: 'task:stop',
  SESSION_STATE: 'session:state',
  RESTART_APP: 'app:restart',
  ARCHIVE_TASK: 'task:archive',
  IS_WORKTREE_DIRTY: 'task:is-worktree-dirty',
  REOPEN_TASK: 'task:reopen',
  TRANSFER_TASK: 'task:transfer',
  CLEAR_INTERRUPTED: 'task:clear-interrupted',
  RENAME_TASK: 'task:rename',
  REGENERATE_TASK_TITLE: 'task:regenerate-title',
  DELETE_TASK: 'task:delete',
  LIST_TASKS: 'task:list',
  REORDER_TASKS: 'tasks:reorder',
  GET_TASK_PRS: 'task:prs',

  // Terminal sessions
  CREATE_DEV_TERMINAL: 'session:create-dev-terminal',
  CLOSE_DEV_TERMINAL: 'session:close-dev-terminal',
  WRITE_TO_SESSION: 'session:write',
  RESIZE_SESSION: 'session:resize',
  ATTACH_SESSION: 'session:attach',

  // Diff
  GET_DIFF: 'diff:get',
  GET_DIFF_STATS: 'diff:stats',
  GET_FILE_STATUSES: 'diff:file-statuses',
  GET_GIT_LOG: 'git:log',
  GET_PR_URL: 'git:pr-url',

  // Walkthrough
  WALKTHROUGH_GET: 'walkthrough:get',
  WALKTHROUGH_GENERATE: 'walkthrough:generate',
  WALKTHROUGH_DIFF: 'walkthrough:diff',
  WALKTHROUGH_REMAP: 'walkthrough:remap',

  // Shell
  OPEN_URL: 'shell:open-url',
  OPEN_IN_TERMINAL: 'shell:open-in-terminal',

  // Activity Log
  CLEAR_ACTIVITY_LOG: 'activity:clear',
  GET_FILE_DIFF: 'activity:file-diff',

  // Token Usage
  GET_TOKEN_USAGE: 'token:get-usage',
  CHANGE_FEED_LOAD: 'change-feed:load',

  // IDE
  OPEN_IN_IDE: 'ide:open',
  PASTE_IMAGE: 'clipboard:paste-image',
  GET_LAST_CHANGED_FILE: 'ide:last-changed-file',

  // Terminal title
  SET_TERMINAL_TITLE: 'task:set-terminal-title',

  // Context capture
  CAPTURE_CONTEXT: 'context:capture',
  FIND_TRANSCRIPT_MATCH: 'context:find-transcript-match',
  GET_API_PORT: 'api:get-port',

  // Claude sessions
  LIST_CLAUDE_SESSIONS: 'claude:list-sessions',
  RESUME_CLAUDE_SESSION: 'claude:resume-session',

  // Integration
  CHECK_INTEGRATION: 'integration:check',
  LIST_CLAUDE_ACCOUNTS: 'integration:claude-accounts',
  RADIO_STATIONS: 'radio:stations',
  INSTALL_INTEGRATION: 'integration:install',
  CHECK_PREREQUISITES: 'integration:prerequisites',

  // Notifications
  SET_ACTIVE_TASK_ID: 'notify:set-active-task',
  GET_LAST_ASSISTANT_MESSAGE: 'notify:last-assistant-message',

  // Dialog
  SELECT_DIRECTORY: 'dialog:select-directory',

  // Clipboard
  READ_CLIPBOARD: 'clipboard:read',

  // PR
  FETCH_PR_INFO: 'pr:fetch-info',
  MATCH_REPO_FOR_PR: 'pr:match-repo',
  CHECK_GH_AVAILABLE: 'gh:check',

  // Notes
  NOTE_LIST: 'note:list',
  NOTE_CREATE: 'note:create',
  NOTE_UPDATE: 'note:update',
  NOTE_DELETE: 'note:delete',

  // Permission
  RESOLVE_PERMISSION: 'permission:resolve',

  // Session Metrics
  GET_SESSION_METRICS: 'metrics:get-session',

  // Stats
  GET_STATS: 'stats:get',

  // Slack
  SLACK_START_OAUTH: 'slack:start-oauth',
  SLACK_DISCONNECT: 'slack:disconnect',

  // Console
  CONSOLE_SESSION: 'console:session',
  CONSOLE_RESET: 'console:reset',
  CONSOLE_STATE: 'console:state',
  MACHINE_LOGIN_START: 'machine:login-start',
  MACHINE_LOGIN_CHECK: 'machine:login-check',

  // Prompt sender
  SEND_PROMPT: 'prompt:send',

  // Curator
  CURATOR_GET_STATE: 'curator:get-state',
  CURATOR_SET_OUTCOME: 'curator:set-outcome',
  CURATOR_RUN_NOW: 'curator:run-now',
  DISK_RECLAIM_SCAN: 'disk-reclaim:scan',
  DISK_RECLAIM_APPLY: 'disk-reclaim:apply',
} as const;

export type IpcChannel = (typeof IPC)[keyof typeof IPC];

// Streaming channels (send/on)
export const IPC_STREAM = {
  SESSION_DATA: 'session:data',
  SESSION_EXIT: 'session:exit',
  ACTIVITY_ENTRY: 'activity:entry',
  CHANGE_FEED_ITEMS: 'change-feed:items',
  WALKTHROUGH_UPDATED: 'walkthrough:updated',
  WALKTHROUGH_PROGRESS: 'walkthrough:progress',
  TASK_SUMMARY: 'task:summary',
  MENU_ACTION: 'menu:action',
  RADIO_TITLE: 'radio:title',
  HOOK_NOTIFICATION: 'hook:notification',
  CONSOLE_NOTIFICATION: 'console:notification',
  MACHINE_LOGIN_NEEDED: 'machine:login-needed',
  PERMISSION_PROMPT: 'permission:prompt',
  STATS_UPDATE: 'stats:update',
  TASK_CREATED: 'task:created',
  TASKS_CHANGED: 'tasks:changed',
  TASK_UPDATED: 'task:updated',
  TASK_CLOSED: 'task:closed',
  SLACK_REACTION: 'slack:reaction',
  CLAUDE_ACTIVE: 'claude:active',
  TASK_TURN_BOUNDARY: 'task:turn-boundary',
  TERMINAL_LOCK: 'terminal:lock',
  TERMINAL_UNLOCK: 'terminal:unlock',
  CURATOR_UPDATE: 'curator:update',
  DISK_RECLAIM_READY: 'disk-reclaim:ready',
  REPOS_CHANGED: 'repos:changed',
  CONFIG_CHANGED: 'config:changed',
  TOAST: 'ui:toast',
} as const;

// Typed API exposed via contextBridge as window.bifrost
export interface BifrostAPI {
  // Config
  loadConfig(): Promise<BifrostConfig>;
  saveConfig(config: BifrostConfig): Promise<void>;
  setIde(ide: 'code' | 'idea' | 'zed'): Promise<void>;

  // Repos
  addRepo(params: AddRepoParams): Promise<Repo>;
  removeRepo(repoId: string): Promise<void>;
  listRepos(): Promise<Repo[]>;
  getRepoBranches(repoId: string): Promise<string[]>;
  getCurrentBranch(repoId: string): Promise<string>;
  getRecentRepos(): Promise<RecentRepo[]>;

  // Tasks
  createTask(params: CreateTaskParams): Promise<Task>;
  listEpicTemplates(): Promise<Array<{ id: string; title: string; text: string }>>;
  markEpicCheckedIn(taskId: string, through: number): Promise<number>;
  closeTask(taskId: string): Promise<void>;
  stopTask(taskId: string): Promise<Task>;
  /** Whether the task's session runs, is mid-turn, or holds text typed at its prompt, asked of the instance that owns it. */
  getSessionState(taskId: string): Promise<SessionState>;
  /** Restarts Bifrost, or only answers how many dev terminals that would end while any are open and force is false. */
  restartApp(force: boolean): Promise<{ restarting: boolean; devTerminals: number; error?: string }>;
  archiveTask(taskId: string): Promise<Task>;
  isWorktreeDirty(taskId: string): Promise<boolean>;
  reopenTask(taskId: string): Promise<Task>;
  /** Moves a task from this machine to the configured machine with that name. */
  transferTask(taskId: string, machine: string): Promise<Task>;
  clearInterrupted(taskId: string): Promise<void>;
  renameTask(taskId: string, name: string): Promise<Task>;
  /**
   * Resolves null when the task has no transcript to summarize or generation
   * fails; `renamedBranch` is null when the worktree branch was left alone.
   */
  regenerateTaskTitle(taskId: string): Promise<{ task: Task; renamedBranch: string | null } | null>;
  deleteTask(taskId: string): Promise<void>;
  listTasks(): Promise<Task[]>;
  reorderTasks(taskIds: string[]): Promise<void>;
  /** The pull request on each task's branch, for the tasks that have one. */
  getTaskPrs(): Promise<Record<string, TaskPr>>;

  // Terminal
  createDevTerminal(taskId: string): Promise<string>;
  closeDevTerminal(taskId: string): Promise<void>;
  writeToSession(sessionId: string, data: string): void;
  resizeSession(sessionId: string, cols: number, rows: number): Promise<void>;
  /** Ask for the session's screen, shaped for a terminal of this size, and match the PTY to it. False when the session is gone. */
  attachSession(sessionId: string, cols: number, rows: number): Promise<boolean>;
  /** `isReplay` marks the attach snapshot; output before it is already part of that snapshot and can be dropped. */
  onSessionData(callback: (sessionId: string, data: string, isReplay: boolean) => void): () => void;
  onSessionExit(callback: (sessionId: string, code: number) => void): () => void;

  // Diff
  getDiff(taskId: string, scope?: 'working' | 'all'): Promise<DiffResult>;
  getDiffStats(taskId: string, scope?: 'working' | 'all'): Promise<DiffStats | null>;
  getFileStatuses(taskId: string, scope?: 'working' | 'all'): Promise<Record<string, string[]>>;
  getGitLog(taskId: string): Promise<GitLogEntry[]>;
  getPrUrl(taskId: string): Promise<string | null>;

  // Walkthrough
  /** `generating`, `progress` and `error` describe the task's latest run, whichever tab started it. */
  getWalkthrough(taskId: string): Promise<{
    walkthrough: Walkthrough | null;
    staleness: Staleness | null;
    generating: boolean;
    /** Null until the run reports any, and always for an agent that does not stream. */
    progress: WalkthroughProgress | null;
    error: string | null;
  }>;
  /** Resolves once the run ends; `onWalkthroughUpdated` fires as it starts and as it ends. */
  generateWalkthrough(taskId: string, focus: string | null): Promise<{ ok: true } | { ok: false; error: string }>;
  /** The walkthrough's own base..head, or the branch as it stands now. */
  getWalkthroughDiff(taskId: string, onCurrentHead: boolean): Promise<string>;
  /** Every anchor followed onto the current head, keyed by step or comment id. */
  remapWalkthrough(taskId: string): Promise<Record<string, Remapped>>;
  onWalkthroughUpdated(callback: (taskId: string) => void): () => void;
  onWalkthroughProgress(callback: (taskId: string, progress: WalkthroughProgress) => void): () => void;

  // Shell
  openUrl(url: string): Promise<void>;
  openInTerminal(dirPath: string): Promise<void>;
  onZoomChanged(callback: (pct: number) => void): () => void;

  // Activity Log
  getFileDiff(worktreePath: string, filePath: string): Promise<string>;
  onActivityEntry(callback: (entry: ActivityEntry) => void): () => void;

  // Token Usage
  getTokenUsage(taskId: string): Promise<TokenUsageResult>;

  // Change feed
  loadChangeFeed(taskId: string): Promise<FeedItem[]>;
  onChangeFeed(callback: (taskId: string, items: FeedItem[]) => void): () => void;

  // Terminal title
  setTerminalTitle(taskId: string, title: string): Promise<void>;

  // IDE
  openInIde(worktreePath: string, filePath?: string, line?: number): Promise<void>;
  /** Stores the clipboard's image on the session's machine and answers its path there, or null when there is none to send. */
  pasteImage(sessionId: string, remoteOnly: boolean): Promise<string | null>;
  getLastChangedFile(taskId: string): Promise<string | null>;

  // Context capture
  captureContext(params: CaptureContextParams): Promise<number>;
  findTranscriptMatch(
    worktreePath: string,
    searchText: string,
  ): Promise<{ jsonlPath: string; lineNumber: number; uuid: string } | null>;
  getApiPort(): Promise<number | null>;

  // Claude sessions
  listClaudeSessions(): Promise<ClaudeSession[]>;
  resumeClaudeSession(externalSessionId: string, cwd: string): Promise<Task>;

  // Integration
  checkIntegration(): Promise<{ installed: boolean; updateAvailable: boolean }>;
  listClaudeAccounts(): Promise<ClaudeAccount[]>;
  /** The station names of the channels file the settings name, or why there are none. */
  radioStations(): Promise<{ names: string[] } | { error: string }>;
  installIntegration(): Promise<void>;
  checkPrerequisites(): Promise<import('../shared/types').PrerequisiteStatus>;

  // Dialog
  selectDirectory(): Promise<string | null>;

  // Clipboard
  readClipboard(): Promise<string>;

  // PR
  fetchPrInfo(repoId: string, prNumber: number, ghRepo?: string): Promise<PrInfo>;
  matchRepoForPr(owner: string, repo: string): Promise<string | null>;
  checkGhAvailable(): Promise<boolean>;

  // Task events
  onTaskSummary(callback: (taskId: string, summary: string) => void): () => void;
  onTaskCreated(callback: (task: Task) => void): () => void;
  /** Another instance connected or went away, so the task list is to be loaded again. */
  onTasksChanged(callback: () => void): () => void;
  /** A task changed in the main process by other means than this window, such as moving to another machine. */
  onTaskUpdated(callback: (task: Task) => void): () => void;
  onTaskClosed(callback: (taskId: string, archived: boolean) => void): () => void;

  // Notifications
  setActiveTaskId(taskId: string | null): Promise<void>;
  getLastAssistantMessage(taskId: string): Promise<string | null>;

  // Hook notifications
  onHookNotification(
    callback: (taskId: string, taskName: string, message: string, title: string, notificationType: string) => void,
  ): () => void;

  /** machine names the machine whose console it is, absent for this one's. */
  onConsoleNotification(callback: (message: string, title: string, machine?: string) => void): () => void;
  /** A machine's Claude has no login in the config dir its sessions use. */
  onMachineLoginNeeded(callback: (machine: string, configDir: string) => void): () => void;

  // Permission prompts
  onPermissionPrompt(callback: (request: PermissionPromptData) => void): () => void;
  resolvePermission(requestId: string, decision: PermissionDecision): Promise<void>;

  // Notes
  listNotes(repoId: string): Promise<Note[]>;
  createNote(repoId: string, text: string): Promise<Note>;
  updateNote(repoId: string, noteId: string, updates: { text?: string; addressed?: boolean }): Promise<Note>;
  deleteNote(repoId: string, noteId: string): Promise<void>;

  // Session Metrics
  getSessionMetrics(taskId: string): Promise<SessionMetricsResult>;

  // Stats
  getStats(since?: number): Promise<void>;
  onStatsUpdate(callback: (data: StatsData) => void): () => void;

  // Slack
  startSlackOAuth(): Promise<void>;
  disconnectSlack(): Promise<void>;
  onSlackReaction(
    callback: (channelId: string, messageTs: string, messageUrl: string, messagePreview: string) => void,
  ): () => void;

  // Console
  consoleSession(machine?: string): Promise<string>;
  resetConsole(machine?: string, resume?: boolean): Promise<string>;
  consoleState(machine?: string): Promise<SessionState>;
  /** Starts Claude's login on a machine, answering the session to show it in. */
  startMachineLogin(machine: string): Promise<string>;
  /** Whether Claude on a machine is logged in now. */
  checkMachineLogin(machine: string): Promise<boolean>;

  // Claude activity
  onClaudeActive(callback: (taskId: string, active: boolean) => void): () => void;
  onTaskTurnBoundary(callback: (taskId: string, at: number) => void): () => void;

  // Prompt sender
  sendPrompt(
    taskId: string,
    text: string,
    mode?: 'direct' | 'queue' | 'only-when-idle',
  ): Promise<{ ok: boolean; error?: string; queued?: boolean }>;
  onTerminalLock(callback: (taskId: string) => void): () => void;
  onTerminalUnlock(callback: (taskId: string) => void): () => void;

  // Curator
  getCuratorState(): Promise<CuratorState>;
  setCuratorOutcome(taskId: string, outcome: TaskOutcome, note?: string): Promise<Task>;
  runCuratorNow(): Promise<void>;
  scanDiskReclaim(): Promise<DiskReclaimScan>;
  applyDiskReclaim(worktreePaths: string[]): Promise<DiskReclaimResult>;
  onDiskReclaimReady(callback: (scan: DiskReclaimScan) => void): () => void;
  onReposChanged(callback: (repos: Repo[]) => void): () => void;
  onConfigChanged(callback: () => void): () => void;
  onCuratorUpdate(callback: (taskId: string, curation: TaskCuration) => void): () => void;

  // Toast (main → renderer)
  onToast(callback: (message: string, duration?: number) => void): () => void;

  // Menu actions
  onMenuAction(callback: (action: string) => void): () => void;
  onRadioTitle(callback: (title: string) => void): () => void;
}
