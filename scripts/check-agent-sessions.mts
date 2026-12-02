/**
 * A session's run.sh starts whichever agent its machine runs, resuming that
 * agent's conversation when it has one. These run run.sh under a temporary
 * home with stub `copilot` and `codex` that record what reached them. Run with
 * `npm run check:agent-sessions`.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failed = 0;
function check(name: string, ok: boolean, detail = '') {
  if (!ok) failed++;
  console.log(`${ok ? 'ok' : 'FAIL'} — ${name}${ok || !detail ? '' : `\n  ${detail}`}`);
}
const show = (value: unknown) => JSON.stringify(value);

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-agents-')));
const home = path.join(root, 'home');
const stubs = path.join(root, 'stubs');
const record = path.join(root, 'record');
const worktree = path.join(root, 'worktree');
for (const dir of [home, stubs, record, worktree]) fs.mkdirSync(dir);
process.env.HOME = home;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.COPILOT_HOME;
delete process.env.CODEX_HOME;

const { writeLocalSession, sessionDir } = await import('../src/main/tmux-session.ts');

for (const agent of ['copilot', 'codex', 'agy']) {
  fs.writeFileSync(path.join(stubs, agent), `#!/bin/sh\nprintf '%s\\0' "$@" > '${record}/${agent}'\n`, { mode: 0o755 });
}

const prompt = `Fix the build.\nIt's "broken" since $(touch "$HOME/injected") and \`id\`.\n-n leads a line.`;

function start(agent: string): string[] {
  fs.rmSync(path.join(record, agent), { force: true });
  execFileSync('sh', [path.join(home, sessionDir('t-agent'), 'run.sh')], {
    env: { ...process.env, HOME: home, PATH: `${stubs}:${process.env.PATH}` },
    stdio: 'pipe',
  });
  return fs.readFileSync(path.join(record, agent), 'utf-8').split('\0').slice(0, -1);
}

const sid = '0b8e2f34-0000-4000-8000-000000000001';
const setUp = (agent: 'copilot' | 'codex', sessionId: string, withPrompt = true) =>
  writeLocalSession({
    home,
    taskId: 't-agent',
    worktreePath: worktree,
    agent,
    sessionId,
    args: ['--flag', 'value with spaces'],
    env: {},
    ...(withPrompt ? { prompt } : {}),
  });

setUp('copilot', sid);
check(
  'Copilot starts under the session id Bifrost chose, with the prompt intact and none of it run',
  show(start('copilot')) === show(['--flag', 'value with spaces', '--session-id', sid, `--interactive=${prompt}`]) &&
    !fs.existsSync(path.join(home, 'injected')),
);
check(
  'a later Copilot start does not send the prompt again',
  show(start('copilot')) === show(['--flag', 'value with spaces', '--session-id', sid]),
);
fs.mkdirSync(path.join(home, '.copilot', 'session-state', sid), { recursive: true });
setUp('copilot', sid);
check(
  'a Copilot session that has a transcript resumes under its id without the prompt',
  show(start('copilot')) === show(['--flag', 'value with spaces', '--session-id', sid]),
);

const trusted = (dir: string) => ['-c', `projects={"${dir}"={trust_level="trusted"}}`];
setUp('codex', '');
check(
  'Codex, which picks its own id, starts with the prompt as its argument',
  show(start('codex')) === show([...trusted(worktree), '--flag', 'value with spaces', '--', prompt]),
);
setUp('codex', sid, false);
check(
  'a Codex session whose id is known but has no transcript starts afresh',
  show(start('codex')) === show([...trusted(worktree), '--flag', 'value with spaces']),
);
const day = path.join(home, '.codex', 'sessions', '2026', '11', '10');
fs.mkdirSync(day, { recursive: true });
fs.writeFileSync(path.join(day, `rollout-2026-11-10T00-00-00-${sid}.jsonl`), '{}\n');
setUp('codex', sid);
check(
  'a Codex session with a transcript resumes it by id without the prompt',
  show(start('codex')) === show(['resume', ...trusted(worktree), '--flag', 'value with spaces', sid]),
);

{
  const main = path.join(root, 'main');
  const linked = path.join(main, '.worktrees', 'linked');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: main, stdio: 'pipe' });
  fs.mkdirSync(main);
  git('init', '-q', '-b', 'main');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');
  git('worktree', 'add', '-q', linked);
  writeLocalSession({
    home,
    taskId: 't-agent',
    worktreePath: linked,
    agent: 'codex',
    sessionId: '',
    args: [],
    env: {},
  });
  check(
    'Codex in a worktree is told its main checkout is trusted, which is where it looks',
    show(start('codex').slice(0, 2)) === show(trusted(main)),
  );
}

{
  const plugin = path.resolve('src/claude-plugin');
  const gemini = path.join(home, '.gemini');
  const settings = path.join(gemini, 'antigravity-cli', 'settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  fs.writeFileSync(settings, show({ trustedWorkspaces: ['/elsewhere'], theme: 'dark' }));
  const servers = path.join(gemini, 'config', 'mcp_config.json');
  fs.mkdirSync(path.dirname(servers), { recursive: true });
  fs.writeFileSync(servers, show({ mcpServers: { other: { command: 'other' } } }));
  const setUpAgy = (sessionId: string, withPrompt = true) =>
    writeLocalSession({
      home,
      taskId: 't-agent',
      worktreePath: worktree,
      agent: 'agy',
      sessionId,
      args: ['--flag', 'value with spaces'],
      env: { BIFROST_PLUGIN_DIR: plugin },
      ...(withPrompt ? { prompt } : {}),
    });
  setUpAgy('');
  check(
    'Antigravity, which picks its own id, starts with the prompt as its first message',
    show(start('agy')) === show(['--flag', 'value with spaces', `--prompt-interactive=${prompt}`]),
  );
  setUpAgy(sid, false);
  check(
    'an Antigravity session whose id is known but has no conversation starts afresh',
    show(start('agy')) === show(['--flag', 'value with spaces']),
  );
  fs.mkdirSync(path.join(gemini, 'antigravity-cli', 'conversations'), { recursive: true });
  fs.writeFileSync(path.join(gemini, 'antigravity-cli', 'conversations', `${sid}.db`), '');
  setUpAgy(sid);
  check(
    'an Antigravity session with a conversation resumes it by id without the prompt',
    show(start('agy')) === show(['--flag', 'value with spaces', '--conversation', sid]),
  );
  const installed = path.join(gemini, 'config', 'plugins', 'bifrost');
  const read = (file: string) => JSON.parse(fs.readFileSync(path.join(installed, file), 'utf-8'));
  const trusted = JSON.parse(fs.readFileSync(settings, 'utf-8'));
  const hooks = show(read('hooks.json'));
  const listed = JSON.parse(fs.readFileSync(servers, 'utf-8')).mcpServers;
  const server = listed?.bifrost;
  check(
    "Antigravity's run.sh trusts the worktree once, installs Bifrost's plugin where Antigravity loads plugins, and lists its MCP server beside the user's",
    show(trusted) === show({ trustedWorkspaces: ['/elsewhere', worktree], theme: 'dark' }) &&
      hooks.includes(show(path.join(plugin, 'hooks', 'bifrost-hook.mjs')).slice(1, -1)) &&
      server?.args?.[0] === path.join(plugin, 'mcp', 'server.mjs') &&
      listed?.other?.command === 'other' &&
      fs.realpathSync(path.join(installed, 'skills')) === path.join(plugin, 'skills'),
    show({ trusted, hooks, listed }),
  );
}

{
  const { modelFlags } = await import('../src/main/agents.ts');
  const flags = {
    claude: modelFlags('claude', { model: 'm', effort: 'high' }),
    codex: modelFlags('codex', { model: 'm', effort: 'high' }),
    copilot: modelFlags('copilot', { model: 'm', effort: 'high' }),
    agy: modelFlags('agy', { model: 'm', effort: 'high' }),
    none: modelFlags('codex', {}),
  };
  check(
    'each agent is given the model and effort in its own flags, and none when neither is chosen',
    show(flags) ===
      show({
        claude: ['--model', 'm', '--effort', 'high'],
        codex: ['-m', 'm', '-c', 'model_reasoning_effort="high"'],
        copilot: ['--model', 'm', '--reasoning-effort', 'high'],
        agy: ['--model', 'm', '--effort', 'high'],
        none: [],
      }),
    show(flags),
  );
}

{
  const { agentLaunch } = await import('../src/main/agents.ts');
  // The plugin's own hook scripts, with a node script that records its mode, in a directory whose name needs quoting.
  const plugin = path.join(root, "plug in's");
  fs.cpSync('src/claude-plugin/hooks', path.join(plugin, 'hooks'), { recursive: true });
  const ran = path.join(record, 'hook');
  fs.writeFileSync(
    path.join(plugin, 'hooks', 'bifrost-hook.mjs'),
    `import fs from 'node:fs'; fs.writeFileSync(${show(ran)}, process.argv[2]);`,
  );
  const { args } = agentLaunch('codex', undefined, { pluginDir: plugin, claudeDir: home });
  const stop = args.find((a) => a.startsWith('hooks.Stop=')) ?? '';
  const command = JSON.parse(stop.slice(stop.indexOf('command=') + 8, stop.lastIndexOf('}]}]'))) as string;
  execFileSync('sh', ['-c', command], { stdio: 'pipe' });
  const mode = fs.readFileSync(ran, 'utf-8');
  check(
    "Codex's Stop hook runs the plugin's node hook script as a notification",
    mode === 'notify',
    show({ command, mode }),
  );
}

fs.rmSync(root, { recursive: true, force: true });
if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
