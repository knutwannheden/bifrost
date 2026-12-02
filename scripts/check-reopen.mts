/**
 * Opening one archived task twice at once rebuilds its worktree once. A stub
 * tmux stands in for the session. Run with `npm run check:reopen`.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { registerHooks } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'bifrost-reopen-')));
process.env.HOME = home;
process.env.TMUX_TMPDIR = home;
const bin = path.join(home, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'tmux'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.includes('/src/') && specifier.startsWith('.') && !path.extname(specifier)) {
      return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const repoPath = path.join(home, 'repo');
const git = (...args: string[]) => execFileSync('git', ['-C', repoPath, ...args], { stdio: 'pipe' });
fs.mkdirSync(path.join(repoPath, '.claude'), { recursive: true });
fs.writeFileSync(path.join(repoPath, '.claude', 'settings.json'), '{}');
execFileSync('git', ['init', '-q', '-b', 'main', repoPath]);
git('add', '.');
git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
git('branch', 'feature');

const { openDatabase } = await import('../src/main/db.ts');
const { importTasks, reopenTaskCore } = await import('../src/main/task-service.ts');

try {
  openDatabase();
  const worktreePath = path.join(repoPath, '.worktrees', 'feature');
  importTasks(
    [
      {
        id: 'task',
        name: 'feature',
        repoId: 'repo',
        baseBranch: 'main',
        branch: 'feature',
        worktreePath,
        status: 'archived',
        hasUnread: false,
        createdAt: 1,
      },
    ],
    [{ id: 'repo', name: 'repo', path: repoPath, defaultBranch: 'main' }],
  );
  const outcomes = await Promise.allSettled([reopenTaskCore('task'), reopenTaskCore('task')]);
  const results = outcomes.map((o) => (o.status === 'rejected' ? (o.reason as Error).message : 'opened'));
  assert.ok(
    results.every((r) => !r.startsWith('Cannot restore worktree')) && fs.existsSync(path.join(worktreePath, '.claude')),
    JSON.stringify(results),
  );
  console.log('ok — opening a task twice at once rebuilds its worktree once');
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}
process.exit(0);
