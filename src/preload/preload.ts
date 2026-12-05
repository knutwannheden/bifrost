import { contextBridge, ipcRenderer } from 'electron';
import { BifrostAPI, IPC, IPC_STREAM } from '../shared/ipc-channels';

const api: BifrostAPI = {
  // Config
  loadConfig: () => ipcRenderer.invoke(IPC.LOAD_CONFIG),
  saveConfig: (config) => ipcRenderer.invoke(IPC.SAVE_CONFIG, config),
  setIde: (ide) => ipcRenderer.invoke(IPC.SET_IDE, ide),

  // Repos
  addRepo: (params) => ipcRenderer.invoke(IPC.ADD_REPO, params),
  removeRepo: (repoId) => ipcRenderer.invoke(IPC.REMOVE_REPO, repoId),
  listRepos: () => ipcRenderer.invoke(IPC.LIST_REPOS),
  getRepoBranches: (repoId) => ipcRenderer.invoke(IPC.GET_REPO_BRANCHES, repoId),
  getCurrentBranch: (repoId) => ipcRenderer.invoke(IPC.GET_CURRENT_BRANCH, repoId),
  getRecentRepos: () => ipcRenderer.invoke(IPC.GET_RECENT_REPOS),

  // Tasks
  createTask: (params) => ipcRenderer.invoke(IPC.CREATE_TASK, params),
  listEpicTemplates: () => ipcRenderer.invoke(IPC.EPIC_TEMPLATES),
  markEpicCheckedIn: (taskId, through) => ipcRenderer.invoke(IPC.EPIC_CHECK_IN, taskId, through),
  closeTask: (taskId) => ipcRenderer.invoke(IPC.CLOSE_TASK, taskId),
  stopTask: (taskId) => ipcRenderer.invoke(IPC.STOP_TASK, taskId),
  getSessionState: (taskId) => ipcRenderer.invoke(IPC.SESSION_STATE, taskId),
  restartApp: (force) => ipcRenderer.invoke(IPC.RESTART_APP, force),
  archiveTask: (taskId) => ipcRenderer.invoke(IPC.ARCHIVE_TASK, taskId),
  isWorktreeDirty: (taskId) => ipcRenderer.invoke(IPC.IS_WORKTREE_DIRTY, taskId),
  reopenTask: (taskId) => ipcRenderer.invoke(IPC.REOPEN_TASK, taskId),
  transferTask: (taskId, machine) => ipcRenderer.invoke(IPC.TRANSFER_TASK, taskId, machine),
  clearInterrupted: (taskId) => ipcRenderer.invoke(IPC.CLEAR_INTERRUPTED, taskId),
  renameTask: (taskId, name) => ipcRenderer.invoke(IPC.RENAME_TASK, taskId, name),
  regenerateTaskTitle: (taskId) => ipcRenderer.invoke(IPC.REGENERATE_TASK_TITLE, taskId),
  deleteTask: (taskId) => ipcRenderer.invoke(IPC.DELETE_TASK, taskId),
  listTasks: () => ipcRenderer.invoke(IPC.LIST_TASKS),
  reorderTasks: (taskIds) => ipcRenderer.invoke(IPC.REORDER_TASKS, taskIds),
  getTaskPrs: () => ipcRenderer.invoke(IPC.GET_TASK_PRS),

  // Terminal
  createDevTerminal: (taskId) => ipcRenderer.invoke(IPC.CREATE_DEV_TERMINAL, taskId),
  closeDevTerminal: (taskId) => ipcRenderer.invoke(IPC.CLOSE_DEV_TERMINAL, taskId),
  writeToSession: (sessionId, data) => ipcRenderer.send(IPC.WRITE_TO_SESSION, sessionId, data),
  resizeSession: (sessionId, cols, rows) => ipcRenderer.invoke(IPC.RESIZE_SESSION, sessionId, cols, rows),
  attachSession: (sessionId, cols, rows) => ipcRenderer.invoke(IPC.ATTACH_SESSION, sessionId, cols, rows),
  onSessionData: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, sessionId: string, data: string, isReplay?: boolean) =>
      callback(sessionId, data, isReplay === true);
    ipcRenderer.on(IPC_STREAM.SESSION_DATA, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.SESSION_DATA, handler);
  },
  onSessionExit: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, sessionId: string, code: number) => callback(sessionId, code);
    ipcRenderer.on(IPC_STREAM.SESSION_EXIT, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.SESSION_EXIT, handler);
  },

  // Diff
  getDiff: (taskId, scope) => ipcRenderer.invoke(IPC.GET_DIFF, taskId, scope),
  getDiffStats: (taskId, scope) => ipcRenderer.invoke(IPC.GET_DIFF_STATS, taskId, scope),
  getFileStatuses: (taskId, scope) => ipcRenderer.invoke(IPC.GET_FILE_STATUSES, taskId, scope),
  getGitLog: (taskId) => ipcRenderer.invoke(IPC.GET_GIT_LOG, taskId),

  // Walkthrough
  getWalkthrough: (taskId) => ipcRenderer.invoke(IPC.WALKTHROUGH_GET, taskId),
  generateWalkthrough: (taskId, focus) => ipcRenderer.invoke(IPC.WALKTHROUGH_GENERATE, taskId, focus),
  getWalkthroughDiff: (taskId, onCurrentHead) => ipcRenderer.invoke(IPC.WALKTHROUGH_DIFF, taskId, onCurrentHead),
  remapWalkthrough: (taskId) => ipcRenderer.invoke(IPC.WALKTHROUGH_REMAP, taskId),
  onWalkthroughUpdated: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string) => callback(taskId);
    ipcRenderer.on(IPC_STREAM.WALKTHROUGH_UPDATED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.WALKTHROUGH_UPDATED, handler);
  },
  onWalkthroughProgress: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      progress: import('../shared/walkthrough').WalkthroughProgress,
    ) => callback(taskId, progress);
    ipcRenderer.on(IPC_STREAM.WALKTHROUGH_PROGRESS, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.WALKTHROUGH_PROGRESS, handler);
  },
  getPrUrl: (taskId) => ipcRenderer.invoke(IPC.GET_PR_URL, taskId),

  // Shell
  openUrl: (url) => ipcRenderer.invoke(IPC.OPEN_URL, url),
  openInTerminal: (dirPath) => ipcRenderer.invoke(IPC.OPEN_IN_TERMINAL, dirPath),
  onZoomChanged: (callback: (pct: number) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, pct: number) => callback(pct);
    ipcRenderer.on('zoom-changed', handler);
    return () => ipcRenderer.removeListener('zoom-changed', handler);
  },

  // Activity Log
  getFileDiff: (worktreePath, filePath) => ipcRenderer.invoke(IPC.GET_FILE_DIFF, worktreePath, filePath),
  onActivityEntry: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, entry: import('../shared/types').ActivityEntry) =>
      callback(entry);
    ipcRenderer.on(IPC_STREAM.ACTIVITY_ENTRY, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.ACTIVITY_ENTRY, handler);
  },

  // Token Usage
  getTokenUsage: (taskId) => ipcRenderer.invoke(IPC.GET_TOKEN_USAGE, taskId),

  // Change feed
  loadChangeFeed: (taskId) => ipcRenderer.invoke(IPC.CHANGE_FEED_LOAD, taskId),
  onChangeFeed: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string, items: import('../shared/types').FeedItem[]) =>
      callback(taskId, items);
    ipcRenderer.on(IPC_STREAM.CHANGE_FEED_ITEMS, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.CHANGE_FEED_ITEMS, handler);
  },

  // Terminal title
  setTerminalTitle: (taskId, title) => ipcRenderer.invoke(IPC.SET_TERMINAL_TITLE, taskId, title),

  // IDE
  openInIde: (worktreePath, filePath?, line?) => ipcRenderer.invoke(IPC.OPEN_IN_IDE, worktreePath, filePath, line),
  getLastChangedFile: (taskId) => ipcRenderer.invoke(IPC.GET_LAST_CHANGED_FILE, taskId),
  pasteImage: (sessionId, remoteOnly) => ipcRenderer.invoke(IPC.PASTE_IMAGE, sessionId, remoteOnly),

  // Context capture
  captureContext: (params) => ipcRenderer.invoke(IPC.CAPTURE_CONTEXT, params),
  findTranscriptMatch: (worktreePath, searchText) =>
    ipcRenderer.invoke(IPC.FIND_TRANSCRIPT_MATCH, worktreePath, searchText),
  getApiPort: () => ipcRenderer.invoke(IPC.GET_API_PORT),

  // Claude sessions
  listClaudeSessions: () => ipcRenderer.invoke(IPC.LIST_CLAUDE_SESSIONS),
  resumeClaudeSession: (externalSessionId, cwd) =>
    ipcRenderer.invoke(IPC.RESUME_CLAUDE_SESSION, externalSessionId, cwd),

  // Integration
  checkIntegration: () => ipcRenderer.invoke(IPC.CHECK_INTEGRATION),
  listClaudeAccounts: () => ipcRenderer.invoke(IPC.LIST_CLAUDE_ACCOUNTS),
  radioStations: () => ipcRenderer.invoke(IPC.RADIO_STATIONS),
  installIntegration: () => ipcRenderer.invoke(IPC.INSTALL_INTEGRATION),
  checkPrerequisites: () => ipcRenderer.invoke(IPC.CHECK_PREREQUISITES),

  // Dialog
  selectDirectory: () => ipcRenderer.invoke(IPC.SELECT_DIRECTORY),

  // Clipboard
  readClipboard: () => ipcRenderer.invoke(IPC.READ_CLIPBOARD),

  // PR
  fetchPrInfo: (repoId, prNumber, ghRepo?) => ipcRenderer.invoke(IPC.FETCH_PR_INFO, repoId, prNumber, ghRepo),
  matchRepoForPr: (owner, repo) => ipcRenderer.invoke(IPC.MATCH_REPO_FOR_PR, owner, repo),
  checkGhAvailable: () => ipcRenderer.invoke(IPC.CHECK_GH_AVAILABLE),

  // Task events
  onTaskSummary: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string, summary: string) => callback(taskId, summary);
    ipcRenderer.on(IPC_STREAM.TASK_SUMMARY, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TASK_SUMMARY, handler);
  },
  onTaskCreated: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, task: import('../shared/types').Task) => callback(task);
    ipcRenderer.on(IPC_STREAM.TASK_CREATED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TASK_CREATED, handler);
  },
  onTasksChanged: (callback) => {
    const handler = () => callback();
    ipcRenderer.on(IPC_STREAM.TASKS_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TASKS_CHANGED, handler);
  },
  onTaskUpdated: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, task: import('../shared/types').Task) => callback(task);
    ipcRenderer.on(IPC_STREAM.TASK_UPDATED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TASK_UPDATED, handler);
  },
  onTaskClosed: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string, archived: boolean) =>
      callback(taskId, archived);
    ipcRenderer.on(IPC_STREAM.TASK_CLOSED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TASK_CLOSED, handler);
  },

  // Notifications
  setActiveTaskId: (taskId) => ipcRenderer.invoke(IPC.SET_ACTIVE_TASK_ID, taskId),
  getLastAssistantMessage: (taskId) => ipcRenderer.invoke(IPC.GET_LAST_ASSISTANT_MESSAGE, taskId),

  // Hook notifications
  onHookNotification: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      taskName: string,
      message: string,
      title: string,
      notificationType: string,
    ) => callback(taskId, taskName, message, title, notificationType);
    ipcRenderer.on(IPC_STREAM.HOOK_NOTIFICATION, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.HOOK_NOTIFICATION, handler);
  },

  onMachineLoginNeeded: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, machine: string, configDir: string) =>
      callback(machine, configDir);
    ipcRenderer.on(IPC_STREAM.MACHINE_LOGIN_NEEDED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.MACHINE_LOGIN_NEEDED, handler);
  },
  onConsoleNotification: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, message: string, title: string, machine?: string) =>
      callback(message, title, machine);
    ipcRenderer.on(IPC_STREAM.CONSOLE_NOTIFICATION, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.CONSOLE_NOTIFICATION, handler);
  },

  // Permission prompts
  onPermissionPrompt: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, request: import('../shared/types').PermissionPromptData) =>
      callback(request);
    ipcRenderer.on(IPC_STREAM.PERMISSION_PROMPT, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.PERMISSION_PROMPT, handler);
  },
  resolvePermission: (requestId, decision) => ipcRenderer.invoke(IPC.RESOLVE_PERMISSION, requestId, decision),

  // Notes
  listNotes: (repoId) => ipcRenderer.invoke(IPC.NOTE_LIST, repoId),
  createNote: (repoId, text) => ipcRenderer.invoke(IPC.NOTE_CREATE, repoId, text),
  updateNote: (repoId, noteId, updates) => ipcRenderer.invoke(IPC.NOTE_UPDATE, repoId, noteId, updates),
  deleteNote: (repoId, noteId) => ipcRenderer.invoke(IPC.NOTE_DELETE, repoId, noteId),

  // Session Metrics
  getSessionMetrics: (taskId) => ipcRenderer.invoke(IPC.GET_SESSION_METRICS, taskId),

  // Stats
  getStats: (since?: number) => ipcRenderer.invoke(IPC.GET_STATS, since),
  onStatsUpdate: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, data: import('../shared/types').StatsData) => callback(data);
    ipcRenderer.on(IPC_STREAM.STATS_UPDATE, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.STATS_UPDATE, handler);
  },

  // Slack
  startSlackOAuth: () => ipcRenderer.invoke(IPC.SLACK_START_OAUTH),
  disconnectSlack: () => ipcRenderer.invoke(IPC.SLACK_DISCONNECT),
  onSlackReaction: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      channelId: string,
      messageTs: string,
      messageUrl: string,
      messagePreview: string,
    ) => callback(channelId, messageTs, messageUrl, messagePreview);
    ipcRenderer.on(IPC_STREAM.SLACK_REACTION, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.SLACK_REACTION, handler);
  },

  // Claude activity
  onClaudeActive: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string, active: boolean) => callback(taskId, active);
    ipcRenderer.on(IPC_STREAM.CLAUDE_ACTIVE, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.CLAUDE_ACTIVE, handler);
  },
  onTaskTurnBoundary: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string, at: number) => callback(taskId, at);
    ipcRenderer.on(IPC_STREAM.TASK_TURN_BOUNDARY, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TASK_TURN_BOUNDARY, handler);
  },

  // Prompt sender
  sendPrompt: (taskId, text, mode) => ipcRenderer.invoke(IPC.SEND_PROMPT, taskId, text, mode),
  onTerminalLock: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string) => callback(taskId);
    ipcRenderer.on(IPC_STREAM.TERMINAL_LOCK, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TERMINAL_LOCK, handler);
  },
  onTerminalUnlock: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, taskId: string) => callback(taskId);
    ipcRenderer.on(IPC_STREAM.TERMINAL_UNLOCK, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TERMINAL_UNLOCK, handler);
  },

  consoleSession: (machine) => ipcRenderer.invoke(IPC.CONSOLE_SESSION, machine),
  resetConsole: (machine, resume) => ipcRenderer.invoke(IPC.CONSOLE_RESET, machine, resume),
  consoleState: (machine) => ipcRenderer.invoke(IPC.CONSOLE_STATE, machine),
  startMachineLogin: (machine) => ipcRenderer.invoke(IPC.MACHINE_LOGIN_START, machine),
  checkMachineLogin: (machine) => ipcRenderer.invoke(IPC.MACHINE_LOGIN_CHECK, machine),

  // Curator
  getCuratorState: () => ipcRenderer.invoke(IPC.CURATOR_GET_STATE),
  setCuratorOutcome: (taskId, outcome, note?) => ipcRenderer.invoke(IPC.CURATOR_SET_OUTCOME, taskId, outcome, note),
  runCuratorNow: () => ipcRenderer.invoke(IPC.CURATOR_RUN_NOW),
  scanDiskReclaim: () => ipcRenderer.invoke(IPC.DISK_RECLAIM_SCAN),
  applyDiskReclaim: (worktreePaths) => ipcRenderer.invoke(IPC.DISK_RECLAIM_APPLY, worktreePaths),
  onReposChanged: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, repos: import('../shared/types').Repo[]) => callback(repos);
    ipcRenderer.on(IPC_STREAM.REPOS_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.REPOS_CHANGED, handler);
  },
  onConfigChanged: (callback) => {
    const handler = () => callback();
    ipcRenderer.on(IPC_STREAM.CONFIG_CHANGED, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.CONFIG_CHANGED, handler);
  },
  onDiskReclaimReady: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, scan: import('../shared/types').DiskReclaimScan) =>
      callback(scan);
    ipcRenderer.on(IPC_STREAM.DISK_RECLAIM_READY, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.DISK_RECLAIM_READY, handler);
  },
  onCuratorUpdate: (callback) => {
    const handler = (
      _event: Electron.IpcRendererEvent,
      taskId: string,
      curation: import('../shared/types').TaskCuration,
    ) => callback(taskId, curation);
    ipcRenderer.on(IPC_STREAM.CURATOR_UPDATE, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.CURATOR_UPDATE, handler);
  },

  // Toast (main → renderer)
  onToast: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, message: string, duration?: number) =>
      callback(message, duration);
    ipcRenderer.on(IPC_STREAM.TOAST, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.TOAST, handler);
  },

  // Menu actions
  onMenuAction: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, action: string) => callback(action);
    ipcRenderer.on(IPC_STREAM.MENU_ACTION, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.MENU_ACTION, handler);
  },
  onRadioTitle: (callback) => {
    const handler = (_event: Electron.IpcRendererEvent, title: string) => callback(title);
    ipcRenderer.on(IPC_STREAM.RADIO_TITLE, handler);
    return () => ipcRenderer.removeListener(IPC_STREAM.RADIO_TITLE, handler);
  },
};

contextBridge.exposeInMainWorld('bifrost', api);
