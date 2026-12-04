import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

const CLI = join(import.meta.dirname, 'cli.ts');
let dir: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'headroom-cli-'));
  // A stand-in for ps on which nothing ever burns CPU, so the real machine's load cannot fail a test.
  const quietPs = join(dir, 'ps-quiet.sh');
  writeFileSync(quietPs, '#!/bin/sh\nprintf "  PID  PPID      TIME COMMAND\\n4243 1 0:00.00 idle\\n"\n', {
    mode: 0o755,
  });
  env = {
    ...process.env,
    HEADROOM_DB: join(dir, 'board.db'),
    HEADROOM_PS: quietPs,
    HEADROOM_SAMPLE_MS: '20',
    HEADROOM_POLL_MS: '50',
    CLAUDE_CODE_SESSION_ID: 'sess-cli',
    BIFROST_SESSION_NAME: undefined,
    HEADROOM_AS: undefined,
  };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function run(args: string[], input?: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env: { ...env, ...extraEnv }, input, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

/** Runs a command the way `patchwork --then` does, with `sh -c` under a process named patchwork. */
function underPatchwork(flags: string[], then: string) {
  const patchwork = join(dir, 'bin', 'patchwork');
  const script = join(dir, 'patchwork.mjs');
  if (!existsSync(patchwork)) {
    mkdirSync(dirname(patchwork));
    symlinkSync(process.execPath, patchwork);
    writeFileSync(
      script,
      `import { spawnSync } from 'node:child_process';
const then = process.argv[process.argv.indexOf('--then') + 1];
process.exit(spawnSync('sh', ['-c', then], { stdio: 'inherit' }).status ?? 1);
`,
    );
  }
  const r = spawnSync(patchwork, [script, ...flags, '--then', then], { env, encoding: 'utf8' });
  return { code: r.status, out: r.stdout + r.stderr };
}

describe('cli', () => {
  test('a queued acquire names the holder the way SendMessage takes it, and exits non-zero', () => {
    const first = run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    expect(first.code).toBe(0);
    expect(first.out).toMatch(/granted #1/);

    const second = run(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']);
    expect(second.code).toBe(1);
    expect(second.out).toMatch(/waiting #2/);
    expect(second.out).toContain('SendMessage');
    expect(second.out).toContain('"bench"');
    expect(second.out).toMatch(/1st in line/);
    expect(second.out).not.toMatch(/granted/);

    const third = run(['acquire', 'cpu', '--shared', '--why', 'more tests', '--as', 'suite-2']);
    expect(third.out).toMatch(/2nd in line/);
  });

  test('--expect tells a queued claim when its turn comes, and renew --expect revises that', () => {
    run(['acquire', 'cpu', '--exclusive', '--keep', '--expect', '17m', '--why', 'JMH run', '--as', 'bench']);
    const queued = run(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']);
    expect(queued.out).toMatch(/1st in line, your turn in about 17m\./);

    run(['renew', '1', '--expect', '25m']);
    expect(run(['renew', '2']).out).toMatch(/your turn in about 25m\./);
  });

  test('-q prints only the claim id, for shell composition, also once a wait for it ends', async () => {
    const r = run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench', '-q']);
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe('1');
    const queued = run(['acquire', 'cpu', '--exclusive', '--why', 'profiling', '--as', 'prof', '-q']);
    expect(queued.code).toBe(1);
    expect(queued.out.trim()).toBe('2');

    const waiting = spawn(
      process.execPath,
      [CLI, 'acquire', 'cpu', '--exclusive', '--why', 'restart', '--as', 'restart', '--wait', '--force', '-q'],
      { env },
    );
    let out = '';
    waiting.stdout.on('data', (d) => {
      out += d;
    });
    const exited = new Promise<number | null>((resolve) => waiting.on('exit', resolve));
    run(['release', '1']);
    run(['release', '2']);
    expect(await exited).toBe(0);
    expect(out.trim()).toBe('3');
  });

  test('hold with a grace period lets the command see the yield request and finish on its own', async () => {
    run(['acquire', 'cpu', '--shared', '--why', 'long tests', '--as', 'suite']);
    const holding = spawn(
      process.execPath,
      [
        CLI,
        'hold',
        '1',
        '--grace',
        'never',
        '--',
        'sh',
        '-c',
        'while [ ! -e "$HEADROOM_YIELD" ]; do sleep 0.05; done; echo saw-yield',
      ],
      { env },
    );
    let out = '';
    holding.stdout.on('data', (d) => (out += d));
    holding.stderr.on('data', (d) => (out += d));
    await new Promise((r) => setTimeout(r, 300));
    run(['seize', 'cpu', '--why', 'hotfix timing', '--as', 'boss']);
    const code = await new Promise<number | null>((r) => holding.on('exit', r));

    expect(out).toContain('saw-yield');
    expect(code).toBe(0);
  }, 10_000);

  test('release --requeue reports the new claim and its place behind the others', () => {
    run(['acquire', 'cpu', '--exclusive', '--why', 'round 1', '--as', 'bench']);
    run(['acquire', 'cpu', '--exclusive', '--why', 'profiling', '--as', 'prof']);
    const r = run(['release', '1', '--requeue']);
    expect(r.out).toMatch(/granted next.*"prof"/);
    expect(r.out).toMatch(/waiting #3.*1st in line/);
  });

  test('after a tool call, a holder hears once of each session that starts waiting behind it', () => {
    const afterTool = (session: string) =>
      run(['hook'], JSON.stringify({ session_id: session, hook_event_name: 'PostToolUse' }));
    const acquireAs = (holder: string, session: string) =>
      run(['acquire', 'cpu', '--exclusive', '--why', `${holder} work`, '--as', holder], undefined, {
        CLAUDE_CODE_SESSION_ID: session,
      });

    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    expect(afterTool('sess-cli').out.trim()).toBe('');

    acquireAs('prof', 'sess-prof');
    const told = afterTool('sess-cli').out;
    expect(told).toContain('prof work');
    expect(told).toContain('headroom release 1 --requeue');
    expect(afterTool('sess-cli').out.trim()).toBe('');
    expect(afterTool('sess-prof').out.trim()).toBe('');

    acquireAs('lint', 'sess-lint');
    expect(afterTool('sess-cli').out).toContain('lint work');
  });

  test('hook injects on change, at session start, and always for a session with a claim', () => {
    const prompt = (session: string) =>
      run(['hook'], JSON.stringify({ session_id: session, hook_event_name: 'UserPromptSubmit' }));
    const start = (session: string) =>
      run(['hook'], JSON.stringify({ session_id: session, hook_event_name: 'SessionStart' }));

    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    expect(prompt('watcher').out).toContain('JMH run');
    expect(prompt('watcher').out.trim()).toBe('');
    expect(start('watcher').out).toContain('JMH run');

    run(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']);
    expect(prompt('watcher').out).toContain('tests');

    expect(prompt('sess-cli').out).toContain('JMH run');
    expect(prompt('sess-cli').out).toContain('JMH run');
  });

  test("other sessions' shared claims coming and going are not a change to a session without a claim", () => {
    const prompt = () =>
      run(['hook'], JSON.stringify({ session_id: 'watcher', hook_event_name: 'UserPromptSubmit' })).out.trim();

    run(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']);
    run(['renew', '1']);
    expect(prompt()).toBe('');
    run(['acquire', 'cpu', '--shared', '--why', 'lint', '--as', 'lint']);
    run(['renew', '2']);
    run(['release', '1']);
    expect(prompt()).toBe('');

    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    expect(prompt()).toContain('JMH run');
  });

  test('status samples how busy the machine is, which the board alone cannot say', () => {
    const r = run(['status']);
    expect(r.out).toMatch(/\d+% busy/);
  });

  test('renew --why restates the reason on the board', () => {
    run(['acquire', 'cpu', '--exclusive', '--why', 'round 1 of 5', '--as', 'bench']);
    run(['renew', '1', '--why', 'round 3 of 5, ~10 min left']);
    expect(run(['status']).out).toContain('round 3 of 5');
  });

  test('run, acquire and seize need no --why, and a claim without one is listed with no dangling reason', () => {
    expect(run(['run', 'cpu', '--shared', '--', 'true']).code).toBe(0);

    run(['acquire', 'cpu', '--exclusive', '--as', 'bench']);
    expect(run(['acquire', 'cpu', '--shared', '--as', 'suite']).out).toMatch(/held by bench \([^)]*\)$/m);
    expect(run(['status']).out).toMatch(/whoever is ready$/m);

    expect(run(['seize', 'cpu', '--as', 'urgent']).out).toContain('seizing #');
    expect(run(['renew', '2']).out).toContain('YIELD REQUESTED by urgent. Stop');
  });

  test('a hold on a claim that stepped aside waits for the resource to come back', async () => {
    run(['acquire', 'cpu', '--exclusive', '--why', 'A/B', '--as', 'bench']);
    run(['renew', '1']);
    expect(run(['acquire', 'cpu', '--exclusive', '--why', 'profile', '--as', 'prof']).out).toMatch(/granted #2/);

    const holding = spawn(process.execPath, [CLI, 'hold', '2', '--', 'sleep', '1'], { env });
    await new Promise((r) => setTimeout(r, 600));
    const started = Date.now();
    const r = run(['hold', '1', '--', 'echo', 'ran']);
    expect(r.out).toContain('waiting for its turn');
    expect(r.out).toContain('ran');
    expect(Date.now() - started).toBeGreaterThan(300);
    await new Promise((r) => holding.on('exit', r));
  });

  test('a session with no name at all is named by its directory and session id', () => {
    const r = run(['acquire', 'cpu', '--shared', '--why', 'tests']);
    expect(r.code).toBe(0);
    expect(run(['status']).out).toContain('offered to headroom/sess-cli');
  });

  test('a Bifrost session without the name variable resolves its name from the local API', async () => {
    const { createServer } = await import('node:http');
    const server = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const ok = req.url === '/find-task' && JSON.parse(body).query === 'sess-cli';
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify(ok ? { ok: true, task: { id: 't1' }, sessionName: 'My Bifrost task' } : { error: 'no' }),
        );
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const port = (server.address() as { port: number }).port;
    try {
      // The server answers from this process, so the CLI must not be waited on synchronously.
      const child = spawn(process.execPath, [CLI, 'acquire', 'cpu', '--shared', '--why', 'tests'], {
        env: { ...env, BIFROST_API_PORT: String(port) },
      });
      const code = await new Promise<number | null>((r) => child.on('exit', r));
      expect(code).toBe(0);
      expect(run(['status']).out).toContain('My Bifrost task');
    } finally {
      server.close();
    }
  });

  test('release names whoever is granted next, so the releaser can tell them', () => {
    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    run(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']);

    const released = run(['release', '1']);
    expect(released.out).toMatch(/granted next.*"suite"/);
    expect(run(['release', '2']).out).not.toContain('granted next');
  });

  test('wait returns once the holder releases', async () => {
    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    run(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']);

    const waiting = spawn(process.execPath, [CLI, 'wait', '2', '--timeout', '5s'], { env });
    let out = '';
    waiting.stdout.on('data', (d) => (out += d));
    await new Promise((r) => setTimeout(r, 150));
    run(['release', '1']);
    const code = await new Promise<number | null>((r) => waiting.on('exit', r));

    expect(code).toBe(0);
    expect(out).toMatch(/granted #2/);
  }, 10_000);

  test('run holds the claim for the command and releases it on exit, passing the exit code through and adding nothing to its output', () => {
    const r = run([
      'run',
      'cpu',
      '--shared',
      '--why',
      'tests',
      '--as',
      'suite',
      '--',
      'sh',
      '-c',
      'echo working; exit 7',
    ]);
    expect(r.out).toBe('working\n');
    expect(r.code).toBe(7);
    expect(run(['status']).out).toMatch(/^nothing claimed/);
  });

  test('run keeps its command and exit code while the board stays locked past the wait, and the claim still ends', async () => {
    const started = join(dir, 'started');
    const running = spawn(
      process.execPath,
      [
        CLI,
        'run',
        'cpu',
        '--shared',
        '--why',
        'tests',
        '--as',
        'suite',
        '--',
        'sh',
        '-c',
        `touch ${started}; sleep 0.5; exit 7`,
      ],
      { env: { ...env, HEADROOM_BUSY_MS: '50' } },
    );
    const exited = new Promise<number | null>((r) => running.on('exit', r));
    while (!existsSync(started)) await new Promise((r) => setTimeout(r, 20));

    const lock = new DatabaseSync(env.HEADROOM_DB!);
    lock.exec('PRAGMA busy_timeout = 2000');
    lock.exec('BEGIN IMMEDIATE');
    await new Promise((r) => setTimeout(r, 1500));
    lock.exec('COMMIT');
    lock.close();

    expect(await exited).toBe(7);
    expect(run(['status']).out).toMatch(/^nothing claimed/);
  }, 10_000);

  test('run that gives up waiting withdraws its claim, since the command never ran', () => {
    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    const r = run([
      'run',
      'cpu',
      '--shared',
      '--why',
      'tests',
      '--as',
      'suite',
      '--timeout',
      '1s',
      '--',
      'echo',
      'never',
    ]);
    expect(r.code).toBe(2);
    expect(r.out).not.toContain('never');
    expect(run(['status']).out).not.toMatch(/waiting/);
  });

  test('a killed hold frees the claim on the next look, and a finished hold hands it back to the session', async () => {
    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    const holding = spawn(process.execPath, [CLI, 'hold', '1', '--', 'sleep', '2'], { env });
    await new Promise((r) => setTimeout(r, 400));
    holding.kill('SIGKILL');
    await new Promise<void>((r) => holding.on('exit', () => r()));
    expect(run(['status']).out).toMatch(/^nothing claimed/);

    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    expect(run(['hold', '2', '--', 'true']).code).toBe(0);
    expect(run(['status']).out).toMatch(/held by bench/);
  }, 10_000);

  test('run stops its command when the claim is asked to yield', async () => {
    const running = spawn(
      process.execPath,
      [CLI, 'run', 'cpu', '--shared', '--why', 'long tests', '--as', 'suite', '--', 'sleep', '30'],
      { env },
    );
    let out = '';
    running.stdout.on('data', (d) => (out += d));
    running.stderr.on('data', (d) => (out += d));
    await new Promise((r) => setTimeout(r, 300));
    run(['seize', 'cpu', '--why', 'hotfix timing', '--as', 'boss']);
    const code = await new Promise<number | null>((r) => running.on('exit', r));

    expect(code).toBe(3);
    expect(out).toMatch(/yield/i);
    expect(out).toContain('boss');
    expect(run(['status']).out).toMatch(/offered to boss/);
  }, 10_000);

  test('an exclusive acquire is refused with the pids while something outside any claim pins the CPU', () => {
    // A stand-in for ps whose one hog burns three CPU-seconds between any two calls.
    const ps = join(dir, 'ps.sh');
    writeFileSync(
      ps,
      '#!/bin/sh\nn=$(cat "$0.n" 2>/dev/null || echo 0); n=$((n+1)); echo $n > "$0.n"\n' +
        'printf "  PID  PPID      TIME COMMAND\\n4242 1 0:%02d.00 hog\\n4243 1 0:00.00 idle\\n" $((n*3))\n',
      { mode: 0o755 },
    );
    const busyEnv = { ...env, HEADROOM_PS: ps, HEADROOM_SAMPLE_MS: '20' };
    const busy = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: busyEnv, encoding: 'utf8' });

    const refused = busy(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    expect(refused.status).toBe(4);
    expect(refused.stdout + refused.stderr).toMatch(/hog.*4242|4242.*hog/);
    expect(run(['status']).out).toMatch(/^nothing claimed/);

    expect(busy(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']).status).toBe(0);
    expect(busy(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench', '--force']).status).toBe(1);
  });

  test('renew tells a holder that someone has asked it to yield', () => {
    run(['acquire', 'cpu', '--shared', '--why', 'tests', '--as', 'suite']);
    run(['seize', 'cpu', '--why', 'hotfix timing', '--as', 'boss']);

    const renewed = run(['renew', '1', '--ttl', '5m']);
    expect(renewed.out).toMatch(/yield/i);
    expect(renewed.out).toContain('boss');
  });

  test('hook prints nothing for an empty board and the injection JSON otherwise', () => {
    const empty = run(['hook'], JSON.stringify({ session_id: 'sess-cli', hook_event_name: 'UserPromptSubmit' }));
    expect(empty.code).toBe(0);
    expect(empty.out.trim()).toBe('');

    run(['acquire', 'cpu', '--exclusive', '--why', 'JMH run', '--as', 'bench']);
    const busy = run(['hook'], JSON.stringify({ session_id: 'onlooker', hook_event_name: 'UserPromptSubmit' }));
    const parsed = JSON.parse(busy.out);
    expect(parsed.systemMessage).toContain('bench');
    expect(parsed.hookSpecificOutput.additionalContext).toContain('JMH run');
  });

  test('run inside patchwork --revert refuses to queue, and says how to put headroom outside', () => {
    const headroom = `"${process.execPath}" "${CLI}" run cpu --shared --why tests -- echo '*Test'`;
    const free = underPatchwork(['--revert'], headroom);
    expect(free.code).toBe(0);
    expect(free.out).toContain('*Test');

    run(['acquire', 'cpu', '--exclusive', '--keep', '--why', 'JMH run', '--as', 'bench']);
    const refused = underPatchwork(['--revert'], `GW_LOG=x ${headroom}`);
    expect(refused.code).toBe(5);
    expect(refused.out).toContain(
      `headroom run cpu --shared --why tests -- patchwork --revert --then "echo '*Test'" <<'EOF'`,
    );
    expect(run(['status']).out).not.toContain('waiting');
  });

  test('run inside patchwork --then without --revert waits, since that edit is meant to stay', () => {
    run(['acquire', 'cpu', '--exclusive', '--keep', '--why', 'JMH run', '--as', 'bench']);
    const r = underPatchwork([], `"${process.execPath}" "${CLI}" run cpu --shared --why tests --timeout 1s -- true`);
    // 5 when the suite itself runs under patchwork --revert, as a mutation check does, since any ancestor counts
    expect(r.code).toBe(2);
  });
});
