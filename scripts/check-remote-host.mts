/**
 * A cached connection to a machine follows the machine's settings as they
 * change, and only a connect someone asked for may start a stopped machine. A
 * stub ssh records what each connect would start. Run with `npm run check:remote-host`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAIL'} — ${name}${ok || !detail ? '' : `\n  ${detail}`}`);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-remote-host-'));
// config.ts fixes its path as it loads.
process.env.HOME = home;
fs.mkdirSync(path.join(home, '.bifrost'));
const configFile = path.join(home, '.bifrost', 'config.json');
const writeMachines = (machines: unknown) => fs.writeFileSync(configFile, JSON.stringify({ machines }));
fs.writeFileSync(path.join(home, '.bifrost', 'api-port'), '1');
// The master records whether Coder's proxy would start the workspace, then fails as against a stopped one.
const bin = path.join(home, 'bin');
const starts = path.join(home, 'starts');
fs.mkdirSync(bin);
fs.writeFileSync(
  path.join(bin, 'ssh'),
  `#!/bin/sh\ncase " $* " in *" -M "*) echo "\${CODER_SSH_DISABLE_AUTOSTART:-starts}" >> ${starts};; esac\nexit 255\n`,
  { mode: 0o755 },
);
process.env.PATH = `${bin}:${process.env.PATH}`;
const { getRemoteHost } = await import('../src/main/remote-host.ts');

try {
  writeMachines([{ name: 'perf', host: 'perf.example' }]);
  const before = getRemoteHost('perf');
  writeMachines([{ name: 'perf', host: 'perf.example', instance: true }]);
  const after = getRemoteHost('perf');
  check(
    "a cached connection sees a machine's setting turned on since",
    after === before && after.machine.instance === true,
    JSON.stringify({ same: after === before, machine: after.machine }),
  );

  const attempts = async (connect: () => Promise<unknown>) => {
    fs.rmSync(starts, { force: true });
    await connect().catch(() => {});
    return fs.existsSync(starts) ? fs.readFileSync(starts, 'utf-8').trim().split('\n') : [];
  };
  const asked = await attempts(() => getRemoteHost('perf').connect());
  const own = await attempts(() => getRemoteHost('perf').connect(false));
  check(
    'a connect someone asked for may start a stopped machine, and one Bifrost makes on its own may not',
    asked.join() === 'starts' && own.join() === 'true',
    JSON.stringify({ asked, own }),
  );

  const unlinked = await attempts(() => getRemoteHost('perf').unlinkInstance());
  check("letting go of an idle machine's instance runs nothing there", unlinked.length === 0, JSON.stringify(unlinked));

  const host = getRemoteHost('perf');
  Object.assign(host, { info: { home: '/home/perf', missing: [], agents: ['claude'], loggedIn: true, apiPort: 1 } });
  const relinked = await attempts(() => host.connect());
  check(
    'a connection whose master is gone connects again rather than answering from the cache',
    relinked.join() === 'starts',
    JSON.stringify(relinked),
  );
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall checks passed');
process.exit(failed ? 1 : 0);
