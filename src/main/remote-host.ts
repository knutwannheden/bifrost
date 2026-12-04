import { type ChildProcess, execFile as execFileCb, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { IPC_STREAM } from '../shared/ipc-channels.ts';
import type { AgentKind, Machine, Task } from '../shared/types.ts';
import { claudeConfigDir, claudeConfigRelative } from './claude-paths.ts';
import { TRUSTED_ENTRY } from './claude-trust.ts';
import { loadConfig } from './config.ts';
import { dotfilesProblems, syncDotfiles } from './dotfiles.ts';
import { emit } from './event-sink.ts';
import { pack, plan } from './instance-deploy.ts';
import { PLUGIN_DEPLOY_DIR, readPluginVersion } from './integration-installer.ts';
import { peerTasks } from './peers.ts';
import { rsyncArgs, syncMachine } from './remote-sync.ts';
import {
  attachArgs,
  configDirScript,
  controlArgs,
  type SessionSpec,
  serverFlags,
  sessionDir,
  sessionFiles,
  shQuote,
  TMUX_SOCKET,
  tmuxConf,
} from './tmux-session.ts';

export { shQuote };

const execFile = promisify(execFileCb);

// Each script is handed to `sh -s` on the machine's stdin, so the remote login
// shell, whichever it is, never parses a quoted value.

/** Bifrost's directory on a machine, relative to the home directory `ssh` starts in. */
const REMOTE_DIR = '.bifrost';
/** A Bifrost install deletes `.bifrost/plugin` as a leftover, so the copy lives under another name. */
const REMOTE_PLUGIN_DIR = `${REMOTE_DIR}/claude-plugin`;

/**
 * Where a machine keeps a repo's clone, relative to its home directory. It is
 * the path the repo has here, so a path a prompt names holds there as well.
 */
export function remoteClonePath(repo: { path: string; githubPath?: string; name: string }): string {
  const relative = path.relative(os.homedir(), repo.path);
  if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) return relative.split(path.sep).join('/');
  return `git/${repo.githubPath ?? repo.name}`;
}

/** A remote worktree sits in its clone's .worktrees directory, as a local one does. */
function cloneOf(worktreePath: string): string {
  const i = worktreePath.lastIndexOf('/.worktrees/');
  if (i < 0) throw new Error(`Not a Bifrost worktree: ${worktreePath}`);
  return worktreePath.slice(0, i);
}

/** The `KEY=value` lines a script prints, the last of each key winning. */
export function parseScriptOutput(output: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const line of output.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0 && /^[A-Z_]+$/.test(line.slice(0, eq))) values[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return values;
}

/** Writes the files a task's session runs from, and trusts its worktree. */
export function sessionSetupScript(spec: SessionSpec): string {
  const dir = `${spec.home}/${sessionDir(spec.taskId)}`;
  return [
    'set -e',
    configDirScript(),
    `node -e ${shQuote(TRUST_JS)} ${shQuote(spec.worktreePath)} ${shQuote(JSON.stringify(TRUSTED_ENTRY))} || true`,
    `d=${shQuote(dir)}`,
    'mkdir -p "$d"',
    ...Object.entries(sessionFiles(spec)).map(([name, content]) => `printf '%s\\n' ${shQuote(content)} > "$d/${name}"`),
  ].join('\n');
}

/** Points run.sh at the session a `/clear` started, so a later attach resumes that one. */
export function sessionIdScript(taskId: string, sessionId: string): string {
  return `printf '%s\\n' ${shQuote(sessionId)} > "$HOME"/${sessionDir(taskId)}/session-id`;
}

/**
 * Prints CWD and BASE for a session something else started there: the work tree of the directory
 * given, else of the deepest process in the session, else that process's directory, and the work
 * tree's default branch. Fails when no such session runs or the directory given is missing.
 */
export function adoptedSessionScript(target: { socket: string; session: string }, directory?: string): string {
  const tmux = ['tmux', ...serverFlags(target.socket)].map(shQuote).join(' ');
  const pane = shQuote(`=${target.session}:`);
  const named = directory?.startsWith('~/') ? `"$HOME"/${shQuote(directory.slice(2))}` : shQuote(directory ?? '');
  return [
    `${tmux} has-session -t ${shQuote(`=${target.session}`)} || exit 1`,
    `cwd=$(${tmux} display-message -p -t ${pane} '#{pane_current_path}') || exit 1`,
    ...(directory
      ? [`cwd=${named}`, `[ -d "$cwd" ] || { echo "$cwd is no directory" >&2; exit 1; }`]
      : [
          `pid=$(${tmux} display-message -p -t ${pane} '#{pane_pid}') || exit 1`,
          // A wrapper such as a login shell can sit elsewhere while the agent below it works in a repo.
          `dir_of() { readlink "/proc/$1/cwd" 2>/dev/null || lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; }`,
          'top=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null)',
          'while pid=$(pgrep -P "$pid" | tail -n 1) && [ -n "$pid" ]; do',
          '  d=$(dir_of "$pid") || continue',
          '  [ -n "$d" ] && cwd=$d',
          '  t=$(git -C "$d" rev-parse --show-toplevel 2>/dev/null) && top=$t',
          'done',
        ]),
    '[ -n "$top" ] || top=$(git -C "$cwd" rev-parse --show-toplevel 2>/dev/null)',
    `printf 'CWD=%s\\n' "\${top:-$cwd}"`,
    `[ -n "$top" ] && printf 'BASE=%s\\n' "$(git -C "$top" symbolic-ref -q --short refs/remotes/origin/HEAD)"`,
    'exit 0',
  ].join('\n');
}

/** Hands a message to a Codex session, which holds it until the session's turn ends. Runs here as well as there. */
export function codexQueueScript(sessionId: string, text: string): string {
  return `codex queue --thread ${shQuote(sessionId)} ${shQuote(`--message=${text}`)}`;
}

/** Ends the task's tmux session, and with it Claude. */
export function stopSessionScript(taskId: string): string {
  return `tmux -L ${TMUX_SOCKET} kill-session -t ${shQuote(`=${taskId}`)} 2>/dev/null || true`;
}

/**
 * Stops the session and deletes its files and the worktree, keeping the branch
 * as a local archive does. A detached HEAD has no branch to rebuild from, so
 * that worktree stays. Prints BRANCH.
 */
export function archiveScript(taskId: string, worktreePath: string): string {
  const clone = shQuote(cloneOf(worktreePath));
  const wt = shQuote(worktreePath);
  return [
    stopSessionScript(taskId),
    `rm -rf "$HOME"/${sessionDir(taskId)}`,
    `[ -d ${wt} ] || exit 0`,
    `branch=$(git -C ${wt} symbolic-ref --short HEAD 2>/dev/null) || exit 0`,
    `printf 'BRANCH=%s\\n' "$branch"`,
    `git -C ${clone} worktree remove --force ${wt}`,
    `git -C ${clone} worktree prune`,
  ].join('\n');
}

/** Builds an archived task's worktree back from its branch. */
export function restoreWorktreeScript(worktreePath: string, branch: string): string {
  const clone = shQuote(cloneOf(worktreePath));
  return [
    'set -e',
    `[ -d ${shQuote(worktreePath)} ] && exit 0`,
    `git -C ${clone} worktree prune`,
    `git -C ${clone} worktree add --quiet ${shQuote(worktreePath)} ${shQuote(branch)}`,
  ].join('\n');
}

/** Prints the worktree's uncommitted changes, which archiving would delete. */
export function statusScript(worktreePath: string): string {
  return `cd ${shQuote(worktreePath)} && git --no-optional-locks status --porcelain`;
}

export interface WorktreeSpec {
  /** Relative to the home directory. */
  clonePath: string;
  url: string;
  baseBranch: string;
  branchName: string;
  slug: string;
  gitName?: string;
  gitEmail?: string;
}

/**
 * Clones the repo on first use and fetches its base branch. Leaves clone, branch
 * and wt set to a branch name nobody holds and the worktree path for it.
 */
export function cloneLines(spec: WorktreeSpec): string[] {
  return [
    'set -e',
    'cd "$HOME"',
    `clone=${shQuote(spec.clonePath)}`,
    'if [ ! -d "$clone/.git" ]; then',
    '  mkdir -p "$(dirname "$clone")"',
    // Cloned beside its place and moved in, so an interrupted clone is never taken for a finished one.
    '  tmp="$clone.partial.$$"',
    '  rm -rf "$tmp"',
    `  git clone --quiet --no-checkout ${shQuote(spec.url)} "$tmp" </dev/null`,
    '  mv "$tmp" "$clone"',
    'fi',
    `git -C "$clone" fetch --quiet origin ${shQuote(spec.baseBranch)} </dev/null`,
    // A clone the user made there may carry an identity of its own, which stays.
    ...(spec.gitName
      ? [`git -C "$clone" config user.name >/dev/null || git -C "$clone" config user.name ${shQuote(spec.gitName)}`]
      : []),
    ...(spec.gitEmail
      ? [`git -C "$clone" config user.email >/dev/null || git -C "$clone" config user.email ${shQuote(spec.gitEmail)}`]
      : []),
    'exclude="$clone/.git/info/exclude"',
    'mkdir -p "$(dirname "$exclude")"',
    'grep -qxF \'/.worktrees/\' "$exclude" 2>/dev/null || printf \'/.worktrees/\\n\' >> "$exclude"',
    `desired=${shQuote(spec.branchName)}`,
    'branch="$desired"',
    'n=2',
    'while git -C "$clone" rev-parse --verify --quiet "refs/heads/$branch" >/dev/null; do',
    '  branch="$desired-$n"',
    '  n=$((n + 1))',
    'done',
    `wt="$HOME/$clone/.worktrees/"${shQuote(spec.slug)}`,
  ];
}

/** Forks a new branch's worktree from the freshly fetched base branch. Prints BRANCH, WORKTREE and BASE. */
export function worktreeScript(spec: WorktreeSpec): string {
  const base = shQuote(`origin/${spec.baseBranch}`);
  return [
    ...cloneLines(spec),
    `git -C "$clone" worktree add --quiet -b "$branch" "$wt" ${base}`,
    `git -C "$wt" branch --quiet --set-upstream-to ${base} "$branch" || true`,
    `printf 'BRANCH=%s\\nWORKTREE=%s\\nBASE=%s\\n' "$branch" "$wt" ${base}`,
  ].join('\n');
}

/**
 * Prints the worktree's changes as one unified diff. Tracked files are diffed
 * against HEAD, or against the merge base with baseRef when one is given. Each
 * untracked file of at most 1 MB follows as an addition.
 */
export function diffScript(worktreePath: string, baseRef?: string): string {
  return [
    `cd ${shQuote(worktreePath)} || exit 0`,
    'base=HEAD',
    ...(baseRef
      ? [
          // A merge in progress is measured from MERGE_HEAD, as resolveDiffBase does locally.
          'head=$(git rev-parse --verify --quiet MERGE_HEAD || echo HEAD)',
          `if mb=$(git merge-base ${shQuote(baseRef)} "$head" 2>/dev/null); then base=$mb; fi`,
        ]
      : []),
    'git --no-optional-locks diff "$base"',
    "git --no-optional-locks ls-files -z --others --exclude-standard | xargs -0 sh -c '" +
      'for f; do [ -f "$f" ] && [ $(($(wc -c < "$f"))) -le 1048576 ] && ' +
      'git --no-optional-locks diff --no-index -- /dev/null "$f"; done; exit 0\' sh',
  ].join('\n');
}

/** A `node -e` program that edits Claude Code's config, leaving one it cannot read alone. */
function editClaudeJson(body: string[]): string {
  return [
    "const fs = require('fs'), os = require('os'), path = require('path');",
    "const file = path.join(process.env.CLAUDE_CONFIG_DIR || os.homedir(), '.claude.json');",
    'let config;',
    'try {',
    "  config = JSON.parse(fs.readFileSync(file, 'utf8'));",
    '} catch {',
    '  process.exit(0);',
    '}',
    ...body,
    "const tmp = file + '.bifrost-' + process.pid;",
    'fs.writeFileSync(tmp, JSON.stringify(config, null, 2));',
    'fs.renameSync(tmp, file);',
  ].join('\n');
}

// Claude rewrites its config often, so each edit writes only when something is missing.
// The key is resolved as trustRoot in claude-trust.ts resolves it.
const TRUST_JS = editClaudeJson([
  "const { execFileSync } = require('child_process');",
  '// A path that does not resolve is trusted as given.',
  'const real = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };',
  'const d = real(process.argv[1]);',
  "const git = (arg) => execFileSync('git', ['-C', d, 'rev-parse', arg], { encoding: 'utf8', stdio: 'pipe' }).trim();",
  'let root;',
  'try {',
  "  const common = path.resolve(d, git('--git-common-dir'));",
  "  root = path.basename(common) === '.git' ? path.dirname(common) : git('--show-toplevel');",
  '} catch {',
  '  root = d;',
  '}',
  'root = real(root);',
  'const projects = (config.projects ??= {});',
  'if (projects[root]?.hasTrustDialogAccepted === true) process.exit(0);',
  'projects[root] = { ...JSON.parse(process.argv[2]), ...projects[root], hasTrustDialogAccepted: true };',
]);

const ONBOARDING_JS = editClaudeJson([
  'const seed = JSON.parse(process.argv[1]);',
  'if (process.argv[2]) seed.lastOnboardingVersion = process.argv[2];',
  'if (Object.keys(seed).every((key) => key in config)) process.exit(0);',
  'for (const [key, value] of Object.entries(seed)) if (!(key in config)) config[key] = value;',
]);

const PLUGIN_VERSION_JS = `console.log(JSON.parse(require('fs').readFileSync('${REMOTE_PLUGIN_DIR}/.claude-plugin/plugin.json', 'utf8')).version)`;

/**
 * Readies a machine for task sessions and reports what it lacks. The hooks and
 * MCP server read the API port from .bifrost/api-port, so writing the forwarded
 * port there connects them to this Bifrost. Onboarding is marked done, with this
 * machine's theme, since its first screen would hold a session's prompt back.
 * Prints HOME, MISSING, AGENTS, LOGGED_IN and PLUGIN_VERSION.
 */
export function prepareScript(opts: { apiPort: number; theme?: string; instance?: boolean }): string {
  const onboarding = { hasCompletedOnboarding: true, ...(opts.theme ? { theme: opts.theme } : {}) };
  return [
    'set -e',
    configDirScript(),
    'cd "$HOME"',
    `mkdir -p ${REMOTE_DIR}/sessions`,
    // On a machine that runs its own instance, api-port is that instance's, and the IDE's API is the peer it links back to.
    `printf '%s\\n' ${opts.apiPort} > ${REMOTE_DIR}/${opts.instance ? 'ide-port' : 'api-port'}`,
    `printf '%s' ${shQuote(tmuxConf())} > ${REMOTE_DIR}/tmux.conf`,
    `version=$(claude --version 2>/dev/null | cut -d' ' -f1)`,
    `node -e ${shQuote(ONBOARDING_JS)} ${shQuote(JSON.stringify(onboarding))} "$version" || true`,
    `printf 'HOME=%s\\n' "$HOME"`,
    'missing=',
    'for c in git tmux node; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done',
    `printf 'MISSING=%s\\n' "\${missing# }"`,
    'agents=',
    'for a in claude copilot codex agy; do command -v "$a" >/dev/null 2>&1 && agents="$agents $a"; done',
    `printf 'AGENTS=%s\\n' "\${agents# }"`,
    `printf 'RSYNC=%s\\n' "$(command -v rsync >/dev/null 2>&1 && echo yes)"`,
    LOGIN_CHECK,
    `printf 'PLUGIN_VERSION=%s\\n' "$(node -e ${shQuote(PLUGIN_VERSION_JS)} 2>/dev/null || true)"`,
  ].join('\n');
}

const LOGIN_CHECK = `if claude auth status </dev/null 2>/dev/null | grep -q '"loggedIn": *true'; then echo LOGGED_IN=yes; else echo LOGGED_IN=no; fi`;

/** Stores the image arriving on stdin among the pastes under ~/.bifrost, removing day-old ones, and prints its path. */
export function pasteScript(name: string): string {
  return [
    `d="$HOME"/${REMOTE_DIR}/paste`,
    'mkdir -p "$d"',
    'find "$d" -type f -mtime +0 -delete',
    `cat > "$d/${name}"`,
    `printf '%s\\n' "$d/${name}"`,
  ].join(' && ');
}

/** Stores an image among the pastes on this machine, and answers its path. */
export function storePasteHere(png: Buffer, name: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', pasteScript(name)], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve(stdout.trim()) : reject(new Error(`storing the paste exited ${code}`)),
    );
    child.stdin.end(png);
  });
}

/** Prints a session's pane as tmux there shows it, escape codes included, and fails when no such session runs. */
export function captureScript(taskId: string): string {
  return `tmux -L ${TMUX_SOCKET} capture-pane -e -p -t ${shQuote(`=${taskId}:`)}`;
}

/** The tmux session a login on the machine runs in, read here like any session. */
export const LOGIN_SESSION = 'login';

/** Readies Claude's login on the machine, under the config dir its sessions use, for a control client to start. */
export function loginScript(): string {
  const run = [configDirScript(), 'export PATH="$HOME/.local/bin:$PATH"', 'exec claude auth login --claudeai'].join(
    '\n',
  );
  return [
    'set -e',
    `tmux -L ${TMUX_SOCKET} kill-session -t =${LOGIN_SESSION} 2>/dev/null || true`,
    `d="$HOME"/${sessionDir(LOGIN_SESSION)}`,
    'mkdir -p "$d"',
    `printf '%s\\n' ${shQuote(run)} > "$d/run.sh"`,
  ].join('\n');
}

const INSTANCE_DIR = `${REMOTE_DIR}/instance`;
/** The port file the instance writes for itself. */
const INSTANCE_PORT_FILE = `${REMOTE_DIR}/instance-port`;
const TMUX = `tmux -L ${TMUX_SOCKET} -f ${REMOTE_DIR}/tmux.conf`;

/** Answers whether an instance's API answers on port $1 within 2 s. */
const PROBE = [
  'probe() {',
  `  node -e "fetch('http://127.0.0.1:'+process.argv[1]+'/list-tasks',{method:'POST',body:'{}',signal:AbortSignal.timeout(2000)}).then(r=>process.exit(r.status===200?0:1),()=>process.exit(1))" "$1" 2>/dev/null`,
  '}',
];

/** Prints INSTANCE_HASH, the build there, and INSTANCE_PORT when its API answers. */
export function instanceStatusScript(): string {
  return [
    'cd "$HOME" || exit 1',
    ...PROBE,
    `printf 'INSTANCE_HASH=%s\\n' "$(cat ${INSTANCE_DIR}/build-hash 2>/dev/null)"`,
    `port=$(cat ${INSTANCE_PORT_FILE} 2>/dev/null)`,
    `if [ -n "$port" ] && probe "$port"; then printf 'INSTANCE_PORT=%s\\n' "$port"; fi`,
  ].join('\n');
}

/**
 * Installs the build unpacked into instance.new and puts it in place. A failure
 * leaves the instance there as it was.
 */
export function installInstanceScript(hash: string): string {
  return [
    'set -e',
    'cd "$HOME"',
    `cd ${INSTANCE_DIR}.new`,
    'npm install --omit=dev --no-audit --no-fund --loglevel=error >/dev/null',
    `printf '%s\\n' ${shQuote(hash)} > build-hash`,
    'cd "$HOME"',
    `rm -rf ${INSTANCE_DIR}`,
    `mv ${INSTANCE_DIR}.new ${INSTANCE_DIR}`,
  ].join('\n');
}

/** Stops the instance and its respawn loop, and waits for it to give up its port file. */
export function stopInstanceScript(): string {
  return [
    'cd "$HOME" || exit 1',
    `${TMUX} kill-session -t =instance 2>/dev/null || true`,
    // A new instance must not race the old one's port file.
    'i=0',
    `while [ -f ${INSTANCE_PORT_FILE} ] && [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done`,
    `rm -f ${INSTANCE_PORT_FILE}`,
  ].join('\n');
}

/**
 * (Re)starts the instance in a respawn loop in Bifrost's tmux server, then
 * prints INSTANCE_PORT once its API answers. The loop restarts it after a
 * crash, and the other tmux sessions are left alone.
 */
export function startInstanceScript(machine: string): string {
  return [
    'cd "$HOME" || exit 1',
    ...PROBE,
    stopInstanceScript(),
    // Given as separate arguments, tmux runs it without the login shell, which need not be sh.
    `${TMUX} new-session -d -s instance sh -c ${shQuote(`cd "$HOME/${INSTANCE_DIR}" && while :; do BIFROST_MACHINE=${shQuote(machine)} BIFROST_PLUGIN_DIR="$HOME/${REMOTE_PLUGIN_DIR}" node headless.js; sleep 2; done`)}`,
    'i=0',
    'while [ $i -lt 300 ]; do',
    `  port=$(cat ${INSTANCE_PORT_FILE} 2>/dev/null)`,
    `  if [ -n "$port" ] && probe "$port"; then printf 'INSTANCE_PORT=%s\\n' "$port"; exit 0; fi`,
    '  sleep 0.1',
    '  i=$((i+1))',
    'done',
    "echo 'the instance did not answer within 30 s' >&2",
    'exit 1',
  ].join('\n');
}

/**
 * Settings a remote session starts with. On a machine where nobody ran Claude by
 * hand, its offer of the fullscreen renderer and its warning about skipped
 * permissions would each hold the prompt back. Remote Control follows this machine.
 */
/**
 * What a session started by an instance on another machine needs, where nobody
 * may ever have run Claude by hand: the plugin the IDE copied there, the
 * settings a remote session starts with, and the machine's name. Empty in the IDE.
 */
export function machineSession(
  permissionMode: string | undefined,
  remoteControl: boolean,
): { settings: Record<string, unknown>; args: string[]; env: Record<string, string> } {
  const dir = process.env.BIFROST_PLUGIN_DIR;
  if (!dir) return { settings: {}, args: [], env: {} };
  const machine = process.env.BIFROST_MACHINE;
  return {
    settings: remoteSessionSettings(permissionMode, remoteControl),
    args: ['--plugin-dir', dir],
    env: machine ? { BIFROST_MACHINE: machine } : {},
  };
}

export function remoteSessionSettings(permissionMode: string | undefined, remoteControl: boolean) {
  return {
    tui: 'default',
    ...(permissionMode === 'skip-permissions' ? { skipDangerousModePermissionPrompt: true } : {}),
    ...(remoteControl ? { remoteControlAtStartup: true } : {}),
  };
}

/** A value from Claude Code's settings on this machine, or else from its global config. */
export function localClaudeValue(key: string): unknown {
  const files = [
    path.join(claudeConfigDir(), 'settings.json'),
    path.join(process.env.CLAUDE_CONFIG_DIR ?? os.homedir(), '.claude.json'),
  ];
  for (const file of files) {
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf-8'))[key];
      if (value !== undefined) return value;
    } catch {
      /* absent or unreadable */
    }
  }
  return undefined;
}

export interface RemoteInfo {
  home: string;
  missing: string[];
  /** The agents installed there. */
  agents: AgentKind[];
  loggedIn: boolean;
  /** Where the Bifrost plugin sits there, or null when this machine has none to copy. */
  pluginDir: string | null;
  /** The port this machine's API is forwarded to there. */
  apiPort: number;
}

const CONTROL_DIR = path.join(os.homedir(), '.bifrost', 'ssh');
/** Connecting may first start a stopped machine, which takes minutes. */
const CONNECT_TIMEOUT_MS = 5 * 60_000;
const EXEC_TIMEOUT_MS = 2 * 60_000;
const UPLOAD_TIMEOUT_MS = 15 * 60_000;
const RELINK_DELAY_MS = 10_000;
const IDLE_CLOSE_MS = 60_000;
const KEEPALIVE = ['-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=4'];

/**
 * Coder's ssh proxy starts a stopped workspace before connecting, unless this
 * says not to. Other hosts ignore it.
 */
const NO_AUTOSTART = { CODER_SSH_DISABLE_AUTOSTART: 'true' };

function sshEnv(mayStart: boolean): NodeJS.ProcessEnv {
  return mayStart ? process.env : { ...process.env, ...NO_AUTOSTART };
}

/** A directory under Bifrost's own tools/, which exists when Bifrost runs from its checkout. */
function bifrostTool(name: string): string | undefined {
  // The main process is bundled into .vite/build, two levels below the checkout.
  if (typeof __dirname !== 'string') return undefined;
  const dir = path.resolve(__dirname, '..', '..', 'tools', name);
  return fs.existsSync(dir) ? dir : undefined;
}

/** A port nothing on this machine's loopback listens on, for a forward to take. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as net.AddressInfo;
      server.close(() => resolve(port));
    });
  });
}

/** The holder that keeps the connection open for the instance's forward. */
const INSTANCE_HOLDER = 'instance';

/**
 * Whether a dropped connection is brought back at once: only for a session
 * still holding it. The instance reconnects at its next use, since connecting
 * starts a machine that stopped.
 */
export function relinks(holders: ReadonlySet<string>): boolean {
  return [...holders].some((h) => h !== INSTANCE_HOLDER);
}

function localApiPort(): number | null {
  try {
    return Number(fs.readFileSync(path.join(os.homedir(), '.bifrost', 'api-port'), 'utf-8').trim()) || null;
  } catch {
    return null;
  }
}

/**
 * One configured machine, reached over an SSH master connection. Every command
 * and tab shares it, and it forwards the Bifrost API to the machine. It stays
 * open while a tab holds it and closes a minute after the last one lets go.
 */
export class RemoteHost {
  /** Kept current as the machine's settings change. A new host name gets a new connection instead. */
  machine: Machine;
  private readonly controlPath: string;
  private master: ChildProcess | null = null;
  private info: RemoteInfo | null = null;
  private linking: Promise<RemoteInfo> | null = null;
  private linkingMayStart = false;
  private readonly holders = new Set<string>();
  /** The forward to the machine's instance, which a new master connection no longer has. */
  private instanceForward: { localPort: number; remotePort: number } | null = null;
  private ensuring: Promise<number> | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private relinkTimer: ReturnType<typeof setTimeout> | null = null;
  /** Commands under way, each holding the connection until it ends. */
  private runs = 0;

  constructor(machine: Machine) {
    this.machine = machine;
    this.controlPath = path.join(CONTROL_DIR, `${machine.name}.sock`);
  }

  /** Without a master to share, `ssh` connects on its own, so a tab never waits on the link. */
  private sshOptions(): string[] {
    return ['-S', this.controlPath, '-o', 'ControlMaster=no', ...KEEPALIVE];
  }

  /**
   * The command that attaches a tmux control client to the task's session on
   * the machine, starting it when it is missing. The login shell there reads
   * the remote command, whose every word is safe for it unquoted.
   */
  controlCommand(
    taskId: string,
    cols: number,
    rows: number,
    options: { adopted?: Task['adopted']; mayStart: boolean },
  ): { command: string; args: string[]; env: NodeJS.ProcessEnv } {
    const { adopted } = options;
    const remote = adopted
      ? ['tmux', ...attachArgs(adopted)].map(shQuote).join(' ')
      : ['tmux', ...controlArgs(REMOTE_DIR, taskId, cols, rows)].join(' ');
    return {
      command: 'ssh',
      args: [...this.sshOptions(), '-T', '-o', 'BatchMode=yes', this.machine.host, remote],
      env: sshEnv(options.mayStart),
    };
  }

  /** The command that opens a login shell with a terminal in a directory on the machine, with env set. */
  shellCommand(dir: string, env: Record<string, string>): { command: string; args: string[] } {
    const vars = Object.entries(env).map(([name, value]) => `${name}=${shQuote(value)}`);
    const remote = `cd ${shQuote(dir)} && exec env ${vars.join(' ')} "$SHELL" -l`;
    return { command: 'ssh', args: [...this.sshOptions(), '-t', '-o', 'BatchMode=yes', this.machine.host, remote] };
  }

  /**
   * The machine, connected and prepared. Bifrost connects on its own only to
   * a machine that is running, so mayStart is for a connect someone asked for.
   */
  connect(mayStart = true): Promise<RemoteInfo> {
    // A master can end unseen, such as one a previous run of Bifrost started, and its socket goes with it.
    if (this.info && !fs.existsSync(this.controlPath)) this.info = null;
    if (this.info) return Promise.resolve(this.info);
    if (this.linking) {
      // A link that may not start the machine fails on a stopped one, which this connect may start.
      return mayStart && !this.linkingMayStart ? this.linking.catch(() => this.connect(true)) : this.linking;
    }
    this.linkingMayStart = mayStart;
    this.linking = this.link(mayStart).finally(() => {
      this.linking = null;
    });
    return this.linking;
  }

  /** Throws naming what the machine lacks for running a task with the agent given, or else the machine's own. */
  async connectReady(taskAgent?: AgentKind, mayStart = true): Promise<RemoteInfo> {
    const info = await this.connect(mayStart);
    const name = this.machine.name;
    const agent = taskAgent ?? this.machine.agent ?? loadConfig().agent ?? 'claude';
    const missing = info.agents.includes(agent) ? info.missing : [...info.missing, agent];
    if (missing.length) throw new Error(`${name} is missing ${missing.join(', ')}`);
    if (agent === 'claude' && !info.loggedIn) {
      const relative = claudeConfigRelative();
      emit(IPC_STREAM.MACHINE_LOGIN_NEEDED, name, relative ? `~/${relative}` : '~/.claude');
      const claude = relative ? `CLAUDE_CONFIG_DIR=~/${relative} claude` : 'claude';
      throw new Error(`Claude is not logged in on ${name}: run ${claude} there once and /login`);
    }
    return info;
  }

  /** Stores an image among the pastes there, and answers its path there. */
  async storePaste(png: Buffer, name: string): Promise<string> {
    await this.connect();
    return (await this.run('', EXEC_TIMEOUT_MS, `sh -c ${shQuote(pasteScript(name))}`, Readable.from([png]))).trim();
  }

  /** Readies a login there, which the session LOGIN_SESSION then runs. */
  async prepareLogin(): Promise<void> {
    await this.exec(loginScript());
  }

  /** Asks Claude there whether it is logged in, and keeps the answer for the next connect. */
  async checkLogin(): Promise<boolean> {
    const loggedIn = parseScriptOutput(await this.exec(`${configDirScript()}\n${LOGIN_CHECK}`)).LOGGED_IN === 'yes';
    if (this.info) this.info = { ...this.info, loggedIn };
    return loggedIn;
  }

  /** Runs a script on the machine with `sh -s`, answering its stdout. */
  async exec(script: string, timeoutMs = EXEC_TIMEOUT_MS, mayStart = true): Promise<string> {
    await this.connect(mayStart);
    return this.run(script, timeoutMs);
  }

  /**
   * Brings the machine's Bifrost instance up to the build here and running, and
   * answers a port on this machine's loopback forwarded to its API. The
   * connection stays open from then on, since the forward lives on it.
   */
  ensureInstance(mayStart = true): Promise<number> {
    this.ensuring ??= this.bringUpInstance(mayStart).finally(() => {
      this.ensuring = null;
    });
    return this.ensuring;
  }

  /**
   * Lets go of the connection the instance's forward held open, so the machine
   * may stop. The instance runs on, for the sessions reached there without Bifrost.
   */
  async unlinkInstance(): Promise<void> {
    const forward = this.instanceForward;
    this.instanceForward = null;
    if (forward) await this.controlForward('cancel', forward).catch(() => {});
    this.release(INSTANCE_HOLDER);
  }

  private async bringUpInstance(mayStart: boolean): Promise<number> {
    await this.connectReady(undefined, mayStart);
    const packed = await pack(process.cwd());
    const status = parseScriptOutput(await this.exec(instanceStatusScript()));
    let remotePort = Number(status.INSTANCE_PORT) || undefined;
    const step = plan({ hash: status.INSTANCE_HASH || undefined, port: remotePort }, packed.hash);
    if (step === 'install') {
      await this.sendTar(
        packed.dir,
        `rm -rf ${INSTANCE_DIR}.new && mkdir -p ${INSTANCE_DIR}.new && tar -xzf - -C ${INSTANCE_DIR}.new`,
        UPLOAD_TIMEOUT_MS,
      );
      await this.exec(installInstanceScript(packed.hash), UPLOAD_TIMEOUT_MS);
    }
    if (step !== 'none')
      remotePort = Number(parseScriptOutput(await this.exec(startInstanceScript(this.machine.name))).INSTANCE_PORT);
    if (!remotePort) throw new Error(`${this.machine.name}: its instance did not report a port`);
    const localPort = await this.forwardInstance(remotePort);
    this.hold(INSTANCE_HOLDER);
    return localPort;
  }

  private async forwardInstance(remotePort: number): Promise<number> {
    const current = this.instanceForward;
    if (current?.remotePort === remotePort) return current.localPort;
    if (current) await this.controlForward('cancel', current).catch(() => {});
    const forward = { localPort: await freePort(), remotePort };
    await this.controlForward('forward', forward);
    this.instanceForward = forward;
    return forward.localPort;
  }

  private controlForward(op: 'forward' | 'cancel', ports: { localPort: number; remotePort: number }) {
    const spec = `127.0.0.1:${ports.localPort}:127.0.0.1:${ports.remotePort}`;
    return execFile('ssh', ['-S', this.controlPath, '-O', op, '-L', spec, this.machine.host], { timeout: 30_000 });
  }

  hold(holder: string): void {
    this.holders.add(holder);
    this.stayOpen();
  }

  release(holder: string): void {
    if (this.holders.delete(holder)) this.closeWhenUnused();
  }

  private stayOpen(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
  }

  /** Closes the connection a minute after nothing uses it, whatever opened it, so the machine may stop. */
  private closeWhenUnused(): void {
    if (this.holders.size > 0 || this.runs > 0) return;
    this.stayOpen();
    this.idleTimer = setTimeout(() => {
      if (this.holders.size === 0 && this.runs === 0) this.close();
    }, IDLE_CLOSE_MS);
  }

  /** Ends the master, including one a previous run of Bifrost left behind. */
  close(): void {
    for (const t of [this.idleTimer, this.relinkTimer]) if (t) clearTimeout(t);
    this.idleTimer = null;
    this.relinkTimer = null;
    this.info = null;
    this.instanceForward = null;
    try {
      execFileSync('ssh', ['-S', this.controlPath, '-O', 'exit', this.machine.host], {
        stdio: 'ignore',
        timeout: 5000,
      });
    } catch {
      /* no master running */
    }
    this.master?.kill();
    this.master = null;
  }

  private async link(mayStart: boolean): Promise<RemoteInfo> {
    const apiPort = localApiPort();
    if (!apiPort) throw new Error('The Bifrost API is not running');
    fs.mkdirSync(CONTROL_DIR, { recursive: true, mode: 0o700 });
    if (!(await this.masterAlive())) {
      this.instanceForward = null;
      fs.rmSync(this.controlPath, { force: true });
      await this.startMaster(mayStart);
    }
    const { stdout } = await execFile(
      'ssh',
      ['-S', this.controlPath, '-O', 'forward', '-R', `0:127.0.0.1:${apiPort}`, this.machine.host],
      { timeout: 30_000 },
    );
    const forwarded = Number(stdout.trim());
    if (!forwarded) throw new Error(`${this.machine.name} did not forward the Bifrost API`);

    const theme = localClaudeValue('theme');
    const prepare = prepareScript({
      apiPort: forwarded,
      theme: typeof theme === 'string' ? theme : undefined,
      // Once its instance holds tasks, the machine keeps api-port for it, even with the setting turned off since.
      instance: this.machine.instance === true || peerTasks().some((t) => t.machine === this.machine.name),
    });
    const out = parseScriptOutput(await this.run(prepare, EXEC_TIMEOUT_MS));
    if (!out.HOME) throw new Error(`${this.machine.name} could not be prepared`);
    const pluginDir = await this.syncPlugin(out.PLUGIN_VERSION, out.HOME);
    if (this.machine.sync) {
      // A sync that fails is logged, and the connection goes on without it.
      await this.syncSetup(out.HOME, out.RSYNC === 'yes').catch((err) =>
        console.warn(`[sync] ${this.machine.name}: ${(err as Error).message}`),
      );
    }
    this.info = {
      home: out.HOME,
      missing: out.MISSING ? out.MISSING.split(' ') : [],
      agents: out.AGENTS ? (out.AGENTS.split(' ') as AgentKind[]) : [],
      loggedIn: out.LOGGED_IN === 'yes',
      pluginDir,
      apiPort: forwarded,
    };
    this.closeWhenUnused();
    return this.info;
  }

  private async masterAlive(): Promise<boolean> {
    try {
      await execFile('ssh', ['-S', this.controlPath, '-O', 'check', this.machine.host], { timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }

  private startMaster(mayStart: boolean): Promise<void> {
    const args = ['-M', '-N', '-S', this.controlPath, '-o', 'ControlPersist=no'];
    args.push('-o', 'BatchMode=yes', ...KEEPALIVE, this.machine.host);
    const master = spawn('ssh', args, { stdio: ['ignore', 'ignore', 'pipe'], env: sshEnv(mayStart) });
    this.master = master;
    let stderr = '';
    master.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString();
    });

    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearInterval(poll);
        clearTimeout(timeout);
        if (err) reject(err);
        else resolve();
      };
      master.on('exit', (code) => {
        if (this.master === master) {
          this.master = null;
          this.info = null;
          this.holders.delete(INSTANCE_HOLDER);
          this.instanceForward = null;
          if (relinks(this.holders)) this.scheduleRelink();
        }
        settle(new Error(`Could not connect to ${this.machine.name}: ${stderr.trim() || `ssh exited with ${code}`}`));
      });
      const poll = setInterval(() => {
        this.masterAlive().then((alive) => alive && settle());
      }, 1000);
      const timeout = setTimeout(() => {
        master.kill();
        settle(new Error(`Timed out connecting to ${this.machine.name}`));
      }, CONNECT_TIMEOUT_MS);
    });
  }

  /** Brings the link back while a tab still holds it. */
  private scheduleRelink(): void {
    if (this.relinkTimer) return;
    this.relinkTimer = setTimeout(() => {
      this.relinkTimer = null;
      if (!relinks(this.holders)) return;
      this.connect(false).catch((err) => {
        console.warn(`[remote] ${this.machine.name}: ${(err as Error).message}`);
        this.scheduleRelink();
      });
    }, RELINK_DELAY_MS);
  }

  private run(
    script: string,
    timeoutMs: number,
    remoteCommand = 'sh -s',
    stdin?: NodeJS.ReadableStream,
  ): Promise<string> {
    return this.holdingOpen(() => this.runNow(script, timeoutMs, remoteCommand, stdin));
  }

  private async holdingOpen<T>(work: () => Promise<T>): Promise<T> {
    this.runs++;
    this.stayOpen();
    try {
      return await work();
    } finally {
      this.runs--;
      this.closeWhenUnused();
    }
  }

  private runNow(
    script: string,
    timeoutMs: number,
    remoteCommand: string,
    stdin?: NodeJS.ReadableStream,
  ): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = spawn('ssh', [...this.sshOptions(), '-o', 'BatchMode=yes', this.machine.host, remoteCommand], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: sshEnv(false),
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d: Buffer) => {
        stdout += d.toString();
      });
      child.stderr.on('data', (d: Buffer) => {
        stderr += d.toString();
      });
      const timer = setTimeout(() => child.kill(), timeoutMs);
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        if (code === 0) resolve(stdout);
        else reject(new Error(`${this.machine.name}: ${stderr.trim() || `exited with ${code}`}`));
      });
      if (stdin) stdin.pipe(child.stdin);
      else child.stdin.end(script);
    });
  }

  /** Copies the plugin this Bifrost installed when the machine holds another version. */
  private async syncPlugin(remoteVersion: string | undefined, home: string): Promise<string | null> {
    const version = readPluginVersion(PLUGIN_DEPLOY_DIR);
    if (!version) return null;
    if (version !== remoteVersion) {
      const dest = REMOTE_PLUGIN_DIR;
      await this.sendTar(
        PLUGIN_DEPLOY_DIR,
        `rm -rf ${dest}.new && mkdir -p ${dest}.new && tar -xzf - -C ${dest}.new && rm -rf ${dest} && mv ${dest}.new ${dest}`,
        EXEC_TIMEOUT_MS,
      );
    }
    return `${home}/${REMOTE_PLUGIN_DIR}`;
  }

  /** Copies a local directory's contents into a fresh directory on the machine, relative to its home directory. */
  async upload(localDir: string, remoteDir: string): Promise<void> {
    await this.connect();
    await this.uploadOverLink(localDir, remoteDir);
  }

  /** upload, for a link that is open or being opened, which connect would wait on. */
  private async uploadOverLink(localDir: string, remoteDir: string): Promise<void> {
    // The remote login shell parses the command, so the path stays to characters it reads literally.
    if (!/^[A-Za-z0-9._/-]+$/.test(remoteDir)) throw new Error(`Unsafe remote directory: ${remoteDir}`);
    const command = `rm -rf ${remoteDir} && mkdir -p ${remoteDir} && tar -xzf - -C ${remoteDir}`;
    await this.sendTar(localDir, command, UPLOAD_TIMEOUT_MS);
  }

  /** Brings the machine's Claude setup in line with this one's, over the link being opened. */
  private async syncSetup(home: string, rsync: boolean): Promise<void> {
    const config = loadConfig();
    const cloned = config.dotfiles ? await this.syncDotfiles(config.dotfiles) : [];
    const { sent, removed } = await syncMachine(
      {
        upload: (localDir, remoteDir) => this.uploadOverLink(localDir, remoteDir),
        exec: (script) => this.run(script, UPLOAD_TIMEOUT_MS),
        ...(rsync && { rsync: (localDir: string, remoteDir: string) => this.rsyncOverLink(localDir, remoteDir) }),
      },
      {
        localHome: os.homedir(),
        remoteHome: home,
        repoPaths: config.repos.filter((r) => !r.multiTaskId).map((r) => r.path),
        syncPaths: config.syncPaths ?? [],
        headroomDir: bifrostTool('headroom'),
        // A config dir outside home has no counterpart there, so that machine keeps ~/.claude.
        configDir: claudeConfigRelative() ? claudeConfigDir() : undefined,
        cloned,
      },
    );
    if (sent.length + removed.length > 0) {
      console.log(
        `[sync] ${this.machine.name}: sent ${sent.join(', ') || 'nothing'}; removed ${removed.join(', ') || 'nothing'}`,
      );
    }
  }

  /** Brings the machine's clone of the dotfiles repo along, answering the entries it keeps. */
  private async syncDotfiles(setting: string): Promise<string[]> {
    const home = os.homedir();
    const gitDir = setting.startsWith('~/') ? path.join(home, setting.slice(2)) : path.resolve(home, setting);
    try {
      const result = await syncDotfiles({ gitDir, home }, (script) => this.run(script, UPLOAD_TIMEOUT_MS));
      const problems = dotfilesProblems(result);
      if (problems.length > 0) emit(IPC_STREAM.TOAST, `${this.machine.name}: ${problems.join('; ')}`, 10_000);
      return result.cloned;
    } catch (err) {
      emit(IPC_STREAM.TOAST, `${this.machine.name}: dotfiles not synced: ${(err as Error).message}`, 10_000);
      return [];
    }
  }

  private async rsyncOverLink(localDir: string, remoteDir: string): Promise<void> {
    const ssh = ['ssh', ...this.sshOptions(), '-o', 'BatchMode=yes'].join(' ');
    const dest = `${this.machine.host}:${remoteDir}`;
    await this.holdingOpen(() =>
      execFile('rsync', ['-e', ssh, ...rsyncArgs(localDir, dest)], { timeout: UPLOAD_TIMEOUT_MS, env: sshEnv(false) }),
    );
  }

  private sendTar(localDir: string, remoteCommand: string, timeoutMs: number): Promise<string> {
    const tar = spawn('tar', ['--no-xattrs', '-C', localDir, '-czf', '-', '.'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    return this.run('', timeoutMs, remoteCommand, tar.stdout);
  }
}

const hosts = new Map<string, RemoteHost>();

/** The configured machine by name, throwing with the names there are when it is not one of them. */
export function getRemoteHost(name: string): RemoteHost {
  const machines = loadConfig().machines ?? [];
  const machine = machines.find((m) => m.name === name);
  if (!machine) {
    const known = machines.map((m) => m.name).join(', ');
    throw new Error(
      known
        ? `No machine named "${name}". Configured machines: ${known}`
        : `No machine named "${name}". None are configured: add one in Bifrost's settings.`,
    );
  }
  const cached = hosts.get(name);
  if (cached && cached.machine.host === machine.host) {
    cached.machine = machine;
    return cached;
  }
  cached?.close();
  const host = new RemoteHost(machine);
  hosts.set(name, host);
  return host;
}

/** Leaves the machines' sessions running, ending only the connections to them. */
export function closeRemoteHosts(): void {
  for (const host of hosts.values()) host.close();
  hosts.clear();
}
