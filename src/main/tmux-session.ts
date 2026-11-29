import fs from 'node:fs';
import path from 'node:path';
import type { AgentKind } from '../shared/types.ts';
import { startLines } from './agents.ts';
import { claudeConfigDirAt, claudeConfigRelative } from './claude-paths.ts';
import { trustDirectory } from './claude-trust.ts';

/** POSIX single quoting, which `sh` reads back verbatim whatever the value holds. */
export function shQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** A tmux server of Bifrost's own, so its settings and sessions stay apart from the user's. */
export const TMUX_SOCKET = 'bifrost';

/**
 * The settings Bifrost's tmux server starts with. Its clients attach in
 * control mode, so tmux draws nothing for them.
 */
const TMUX_CONF = [
  'set -g history-limit 50000',
  'set -g window-size latest',
  // The tab reads the pane's bytes directly, so programs there write for xterm.js.
  'set -g default-terminal xterm-256color',
];

/** The configuration Bifrost's tmux server starts with, on every machine. */
export function tmuxConf(): string {
  return `${TMUX_CONF.join('\n')}\n`;
}

/** A task's session files, relative to the home directory. */
export function sessionDir(taskId: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(taskId)) throw new Error(`Unsafe task id: ${taskId}`);
  return `.bifrost/sessions/${taskId}`;
}

export interface SessionSpec {
  home: string;
  taskId: string;
  worktreePath: string;
  /** Absent means Claude. */
  agent?: AgentKind;
  /** The conversation to resume, and the id to start under while it has none. Codex, which picks its own, gets ''. */
  sessionId: string;
  args: string[];
  env: Record<string, string>;
  /** Sent as the first message of a session that has no transcript yet. */
  prompt?: string;
}

/** The line that gives a script on another machine the config dir Bifrost runs with, or Claude's default. */
export function configDirScript(): string {
  const relative = claudeConfigRelative();
  return relative ? `export CLAUDE_CONFIG_DIR="$HOME"/${shQuote(relative)}` : 'unset CLAUDE_CONFIG_DIR';
}

/**
 * The files in a task's session directory, by name, each written with a
 * newline after it. run.sh resumes the transcript when there is one, and
 * otherwise starts the session with its prompt.
 */
export function sessionFiles(spec: SessionSpec): Record<string, string> {
  const dir = `${spec.home}/${sessionDir(spec.taskId)}`;
  const exports = Object.entries(spec.env).map(([name, value]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`Unsafe variable name: ${name}`);
    return `export ${name}=${shQuote(value)}`;
  });
  const configDir = claudeConfigDirAt(spec.home);
  const run = [
    // Set or cleared here, since the tmux server keeps whatever environment it started with.
    configDir ? `export CLAUDE_CONFIG_DIR=${shQuote(configDir)}` : 'unset CLAUDE_CONFIG_DIR',
    ...exports,
    // Claude shows links in a terminal it recognises and takes its colour depth from COLORTERM.
    // Inside tmux it sees neither, so the pane claims a terminal Claude knows.
    // FORCE_HYPERLINK would also reach the tools Claude runs, and it overrides their check for a terminal.
    'export TERM_PROGRAM=ghostty COLORTERM=truecolor',
    `d=${shQuote(dir)}`,
    // Tools such as headroom sit in ~/.local/bin, which only a login shell puts on PATH.
    'export PATH="$HOME/.local/bin:$PATH"',
    `cd ${shQuote(spec.worktreePath)} || exit 1`,
    // A session that outlives Bifrost keeps this name while its task may be renamed.
    `printf '%s\\n' "$BIFROST_SESSION_NAME" > "$d/started-name"`,
    'sid=$(cat "$d/session-id")',
    `set -- ${spec.args.map(shQuote).join(' ')}`,
    ...startLines(spec.agent ?? 'claude'),
  ].join('\n');
  return {
    agent: spec.agent ?? 'claude',
    'session-id': spec.sessionId,
    ...(spec.prompt !== undefined ? { prompt: spec.prompt } : {}),
    'run.sh': run,
  };
}

/**
 * The arguments that attach a tmux control client to the task's session,
 * starting it from run.sh when it is missing. base is Bifrost's directory.
 * Every argument is safe for a login shell to read unquoted when base is.
 */
/** A client that ignores its size leaves the window's size to the others, as one with no screen of its own should. */
export function controlArgs(
  base: string,
  taskId: string,
  cols: number,
  rows: number,
  options: { ignoreSize?: boolean } = {},
): string[] {
  const dir = `${base}/sessions/${path.basename(sessionDir(taskId))}`;
  return [
    ...['-u', '-L', TMUX_SOCKET, '-f', `${base}/tmux.conf`, '-C'],
    ...['new-session', '-A', ...(options.ignoreSize ? ['-f', 'ignore-size'] : [])],
    ...['-s', taskId, '-x', `${cols}`, '-y', `${rows}`],
    ...['sh', `${dir}/run.sh`],
  ];
}

/** The flags naming a tmux server: a path to its socket, or its name in tmux's own directory. */
export function serverFlags(socket: string): string[] {
  return socket.includes('/') ? ['-S', socket] : ['-L', socket];
}

/** The arguments that attach a tmux control client to a session something else started, failing once it has ended. */
export function attachArgs(target: { socket: string; session: string }): string[] {
  return ['-u', ...serverFlags(target.socket), '-C', 'attach-session', '-t', `=${target.session}`];
}

/**
 * A script printing BUSY=yes while a command runs under the session's pane.
 * Claude runs every command, a subagent's or a background one's too, in a
 * shell that sources its shell snapshot. Another agent's commands are told
 * from the servers it starts with it by starting more than graceSeconds later.
 */
export function busyScript(target: { socket: string; session: string }, agent: AgentKind, graceSeconds = 60): string {
  const tmux = ['tmux', ...serverFlags(target.socket)].map(shQuote).join(' ');
  const marker = agent === 'claude' ? 'shell-snapshots' : '';
  return `pane=$(${tmux} list-panes -t ${shQuote(`=${target.session}:`)} -F '#{pane_pid}' 2>/dev/null | head -n 1)
[ -n "$pane" ] || { echo BUSY=no; exit 0; }
ps -A -o pid= -o ppid= -o etime= -o args= | awk -v root="$pane" -v marker=${shQuote(marker)} -v grace=${graceSeconds} '
function seconds(t,  a, n, days) {
  days = 0
  if (index(t, "-")) { split(t, a, "-"); days = a[1]; t = a[2] }
  n = split(t, a, ":")
  return days * 86400 + (n == 3 ? a[1] * 3600 + a[2] * 60 + a[3] : a[1] * 60 + a[2])
}
{ parent[$1] = $2; age[$1] = seconds($3); line[$1] = $0 }
END {
  under[root] = 1
  do {
    grew = 0
    for (pid in parent) if (!(pid in under) && (parent[pid] in under)) { under[pid] = 1; grew = 1 }
  } while (grew)
  busy = "no"
  for (pid in under) {
    if (pid == root) continue
    if (marker != "" ? index(line[pid], marker) > 0 : age[pid] < age[root] - grace) busy = "yes"
  }
  print "BUSY=" busy
}'`;
}

/** Writes Bifrost's tmux configuration and the task's session files under this machine's home. */
export function writeLocalSession(spec: SessionSpec): void {
  const dir = path.join(spec.home, sessionDir(spec.taskId));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(spec.home, '.bifrost', 'tmux.conf'), tmuxConf());
  for (const [name, content] of Object.entries(sessionFiles(spec))) {
    fs.writeFileSync(path.join(dir, name), `${content}\n`);
  }
  trustDirectory(spec.worktreePath);
}

/** sessionIdScript, for a session on this machine. */
export function writeLocalSessionId(home: string, taskId: string, sessionId: string): void {
  const dir = path.join(home, sessionDir(taskId));
  if (fs.existsSync(dir)) fs.writeFileSync(path.join(dir, 'session-id'), `${sessionId}\n`);
}

/** The name the task's session on this machine started under, as run.sh recorded it. */
export function startedName(home: string, taskId: string): string | undefined {
  try {
    return fs.readFileSync(path.join(home, sessionDir(taskId), 'started-name'), 'utf-8').trim() || undefined;
  } catch {
    return undefined;
  }
}
