/**
 * Bifrost lets go of a task's machine only when nothing says the task is
 * working, since letting go can stop the machine and the work on it. The script
 * that looks for commands is run against processes of the check's own, with a
 * stub tmux naming one of them as the pane. Run with `npm run check:idle-sessions`.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  forgetSession,
  hookArrived,
  IDLE_DISCONNECT_MS,
  quietForDisconnect,
  SUBAGENT_DISCONNECT_MAX_MS,
  SUBAGENT_MAX_MS,
  subagentStarted,
  subagentsRunning,
} from '../src/main/activity-state.ts';
import { busyScript } from '../src/main/tmux-session.ts';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAIL'} — ${name}${ok || !detail ? '' : `\n  ${detail}`}`);
}

const T0 = 10 * IDLE_DISCONNECT_MS;
const idle = { midTurn: false, lastTurnBoundaryAt: T0 };

{
  forgetSession('t');
  check(
    'a task quiet since its saved turn boundary is let go of once the wait is over',
    !quietForDisconnect('t', idle, T0 + IDLE_DISCONNECT_MS - 1) &&
      quietForDisconnect('t', idle, T0 + IDLE_DISCONNECT_MS),
  );
  check('a task mid-turn is never quiet', !quietForDisconnect('t', { midTurn: true }, T0 * 2));
  hookArrived('t', T0 + IDLE_DISCONNECT_MS / 2);
  check('a hook since the turn boundary starts the wait over', !quietForDisconnect('t', idle, T0 + IDLE_DISCONNECT_MS));
}

{
  forgetSession('t');
  subagentStarted('t', T0);
  const at = T0 + IDLE_DISCONNECT_MS;
  check(
    'a subagent holds the machine after it stopped holding the turn',
    !subagentsRunning('t', T0 + SUBAGENT_MAX_MS + 1) && !quietForDisconnect('t', idle, at),
  );
  check(
    'a subagent whose stop never arrived holds it for a bounded time',
    quietForDisconnect('t', idle, T0 + SUBAGENT_DISCONNECT_MAX_MS),
  );
}

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-idle-')));
const children: ReturnType<typeof spawn>[] = [];
/** A process of the check's own, under the pane's, with the command line given. */
function run(command: string, args: string[]): number {
  const child = spawn(command, args, { stdio: 'ignore' });
  children.push(child);
  return child.pid as number;
}

try {
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  // The pane is a shell running the agent, as run.sh does.
  const snapshot = path.join(root, '.claude', 'shell-snapshots', 'snapshot-zsh-1.sh');
  fs.mkdirSync(path.dirname(snapshot), { recursive: true });
  fs.writeFileSync(snapshot, '');
  const busy = (pane: number, agent: Parameters<typeof busyScript>[1], graceSeconds?: number) => {
    fs.writeFileSync(path.join(bin, 'tmux'), `#!/bin/sh\necho ${pane}\n`, { mode: 0o755 });
    const out = execFileSync('sh', ['-c', busyScript({ socket: 'bifrost', session: 't' }, agent, graceSeconds)], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      encoding: 'utf-8',
    });
    return out.trim();
  };

  const quiet = run('sh', ['-c', 'sleep 60 & wait']);
  const working = run('sh', ['-c', `sh -c '. ${snapshot}; sleep 60' & wait`]);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  check(
    "a Claude session runs a command while a shell sourcing Claude's snapshot is under its pane",
    busy(working, 'claude') === 'BUSY=yes' && busy(quiet, 'claude') === 'BUSY=no',
    `${busy(working, 'claude')} ${busy(quiet, 'claude')}`,
  );
  check(
    'another agent runs a command while a process started well after its pane is under it',
    // A grace below zero counts the check's processes, all as old as the pane, as started after it.
    busy(quiet, 'codex', -3600) === 'BUSY=yes' && busy(quiet, 'codex') === 'BUSY=no',
    `${busy(quiet, 'codex', -3600)} ${busy(quiet, 'codex')}`,
  );
  check('a session that is gone runs nothing', busy(999_999_999, 'claude') === 'BUSY=no');
} finally {
  for (const child of children) child.kill();
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
