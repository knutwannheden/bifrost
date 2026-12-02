/**
 * The hooks Claude, Codex and Copilot raise move a task between working and
 * idle as the agent does. Runs a headless instance under a temporary home and
 * posts hooks to it, directly and through the plugin's hook script. Run with
 * `npm run check:agent-hooks`.
 */
import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IPC } from '../src/shared/ipc-channels.ts';
import type { SessionState, Task } from '../src/shared/types.ts';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAIL'} — ${name}${ok || !detail ? '' : `\n  ${detail}`}`);
}
const show = (value: unknown) => JSON.stringify(value);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

execFileSync('npm', ['run', '-s', 'build:headless'], { stdio: 'pipe' });

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-hooks-')));
const home = path.join(root, 'home');
const tmp = path.join(root, 'tmp');
for (const dir of [path.join(home, '.bifrost'), tmp]) fs.mkdirSync(dir, { recursive: true });
const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, TMPDIR: tmp, TMUX_TMPDIR: root };
delete env.CLAUDE_CONFIG_DIR;
delete env.TMUX;
delete env.BIFROST_API_PORT;

const portFile = path.join(home, '.bifrost', 'api-port');
const instance: ChildProcess = spawn('node', ['.vite/headless/headless.js'], { env, stdio: 'ignore' });
let port = '';
const post = async (route: string, body: unknown) =>
  (await fetch(`http://127.0.0.1:${port}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).then((r) => r.json())) as Record<string, unknown>;
const call = async (channel: string, ...args: unknown[]) => (await post('/call', { channel, args })).result;
const hook = (event: string, extra: Record<string, unknown> = {}) =>
  post('/hook', { hook_event_name: event, bifrost_task_id: 't1', bifrost_context: 'code', cwd: tmp, ...extra });
/** Runs the plugin's hook script as an agent would, from the session's environment, and returns what it prints. */
const runHook = (mode: string, input: unknown, extraEnv: NodeJS.ProcessEnv = {}) =>
  execFileSync('node', ['src/claude-plugin/hooks/bifrost-hook.mjs', mode], {
    env: { ...env, BIFROST_TASK_ID: 't1', BIFROST_CONTEXT: 'code', ...extraEnv },
    input: JSON.stringify(input && typeof input === 'object' ? { cwd: tmp, ...input } : input),
  }).toString();
const busy = async () => ((await call(IPC.SESSION_STATE, 't1')) as SessionState).busy;

try {
  for (const end = Date.now() + 15_000; !fs.existsSync(portFile) && Date.now() < end; ) await sleep(50);
  port = fs.readFileSync(portFile, 'utf8').trim();
  const t1: Task = {
    id: 't1',
    name: 't1',
    repoId: 'r',
    baseBranch: 'main',
    worktreePath: tmp,
    status: 'stopped',
    hasUnread: false,
    createdAt: 1,
    sessionId: 's1',
  };
  await post('/import-tasks', { tasks: [t1], repos: [] });

  {
    await hook('UserPromptSubmit');
    await hook('Notification', { notification_type: 'shell_completed' });
    const afterShell = await busy();
    await hook('Notification', { notification_type: 'permission_prompt' });
    const afterPrompt = await busy();
    check(
      'a notification that a shell finished leaves the task working, and one that asks for the user leaves it idle',
      afterShell === true && afterPrompt === false,
      show({ afterShell, afterPrompt }),
    );
  }

  {
    await hook('UserPromptSubmit');
    await hook('Interrupt');
    const after = await busy();
    check('a turn the user interrupts leaves the task idle', after === false, show({ after }));
  }

  {
    await post('/session-start', {
      hook_event_name: 'SessionStart',
      source: 'fork',
      session_id: 'f1',
      bifrost_task_id: 't1',
      bifrost_context: 'code',
      cwd: tmp,
    });
    const tasks = (await call(IPC.LIST_TASKS)) as Task[];
    const sessionId = tasks.find((t) => t.id === 't1')?.sessionId;
    check("a fork's session start leaves the task's session as it was", sessionId === 's1', show({ sessionId }));
  }
  {
    const prompted = runHook('prompt-submit', { hook_event_name: 'UserPromptSubmit' });
    const afterPrompt = await busy();
    const stopped = runHook('notify', { hook_event_name: 'Stop' });
    const afterStop = await busy();
    runHook('session-start', { hook_event_name: 'SessionStart', source: 'resume', session_id: 's2' });
    const sessionId = ((await call(IPC.LIST_TASKS)) as Task[]).find((t) => t.id === 't1')?.sessionId;
    const permission = runHook('permission', { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} });
    check(
      "the hook script reaches the task through the session's environment and the port file, and prints only an answer for the agent",
      afterPrompt === true &&
        afterStop === false &&
        sessionId === 's2' &&
        prompted === '' &&
        stopped === '' &&
        permission.trim() === '{}',
      show({ afterPrompt, afterStop, sessionId, prompted, stopped, permission }),
    );
  }
  {
    // Antigravity names its events its own way, and its payload carries the conversation id camelCased.
    await post('/import-tasks', { tasks: [{ ...t1, id: 'g', name: 'g', agent: 'agy', sessionId: 'old' }], repos: [] });
    const agy = (input: Record<string, unknown>, extraEnv: NodeJS.ProcessEnv = {}) =>
      runHook('agy', { conversationId: 'g1', ...input }, { BIFROST_TASK_ID: 'g', ...extraEnv });
    const sessionOf = async () => ((await call(IPC.LIST_TASKS)) as Task[]).find((t) => t.id === 'g')?.sessionId;
    const working = async () => ((await call(IPC.SESSION_STATE, 'g')) as SessionState).busy;
    fs.writeFileSync(path.join(tmp, 'CLAUDE.md'), 'Run the checks.');
    const outside = agy(
      { hookEventName: 'SessionStart', conversationId: 'g0' },
      { BIFROST_TASK_ID: '', BIFROST_CONTEXT: '' },
    );
    const untouched = await sessionOf();
    const started = agy({ hookEventName: 'SessionStart' });
    const sessionId = await sessionOf();
    const prompted = agy({ hookEventName: 'PreInvocation', invocationNum: 0 });
    const afterPrompt = await working();
    const stopped = agy({ hookEventName: 'Stop', terminationReason: 'NO_TOOL_CALL' });
    const afterStop = await working();
    const injected = (JSON.parse(started).injectSteps ?? [])[0]?.systemMessage?.systemMessage ?? '';
    check(
      "Antigravity's hooks report its conversation and start and end the task's turns, and its first is pointed at the repo's CLAUDE.md",
      sessionId === 'g1' &&
        afterPrompt === true &&
        afterStop === false &&
        prompted.trim() === '{}' &&
        stopped.trim() === '{}' &&
        injected.includes(path.join(tmp, 'CLAUDE.md')),
      show({ sessionId, afterPrompt, afterStop, prompted, stopped, started }),
    );
    check(
      'an Antigravity session Bifrost did not start is answered and left alone',
      outside.trim() === '{}' && untouched === 'old',
      show({ outside, untouched }),
    );
  }
  {
    // An answer the user gives in Bifrost arrives well after the request, from a server of its own.
    const late = spawn(process.execPath, [
      '-e',
      `require('node:http').createServer((q, r) => { q.resume(); q.on('end', () => setTimeout(() => r.end('{"hookSpecificOutput":{}}'), 300)); }).listen(0, '127.0.0.1', function () { console.log(this.address().port); });`,
    ]);
    const latePort = await new Promise<string>((resolve) => late.stdout.once('data', (d) => resolve(String(d).trim())));
    let answered = '';
    let notObject = '';
    try {
      answered = runHook('permission', { tool_name: 'Read' }, { BIFROST_API_PORT: latePort });
      notObject = runHook('notify', null, { BIFROST_API_PORT: latePort });
    } catch (err) {
      notObject = String(err);
    } finally {
      late.kill();
    }
    check(
      'the hook script waits for an answer that comes late, and passes over input that is not an object',
      answered.trim() === '{"hookSpecificOutput":{}}' && notObject === '',
      show({ answered, notObject }),
    );
  }
} finally {
  instance.kill('SIGTERM');
  await sleep(300);
  if (instance.exitCode === null) instance.kill('SIGKILL');
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
