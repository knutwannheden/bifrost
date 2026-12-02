// Run by an Antigravity session's run.sh in its worktree, before Antigravity starts.
// Antigravity loads plugins and trusts folders only from its own config, so this
// trusts the worktree and installs this plugin there. Its MCP server goes in the
// global list, since Antigravity starts a plugin's own only for an Antigravity account.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const plugin = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const gemini = path.join(os.homedir(), '.gemini');

function writeIfChanged(file, content) {
  try {
    if (fs.readFileSync(file, 'utf8') === content) return;
  } catch {}
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, file);
}

const json = (value) => `${JSON.stringify(value, null, 2)}\n`;

function readJson(file) {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'));
    return value && typeof value === 'object' ? value : {};
  } catch {
    return {};
  }
}

// Antigravity asks about each folder by the path the shell shows, not the resolved one.
const here = process.env.PWD || process.cwd();
const settingsFile = path.join(gemini, 'antigravity-cli', 'settings.json');
const settings = readJson(settingsFile);
const trusted = Array.isArray(settings.trustedWorkspaces) ? settings.trustedWorkspaces : [];
if (!trusted.includes(here)) writeIfChanged(settingsFile, json({ ...settings, trustedWorkspaces: [...trusted, here] }));

const installed = path.join(gemini, 'config', 'plugins', 'bifrost');
let version;
try {
  version = JSON.parse(fs.readFileSync(path.join(plugin, '.claude-plugin', 'plugin.json'), 'utf8')).version;
} catch {}
const quoted = (s) => `'${s.replaceAll("'", "'\\''")}'`;
const handler = [
  { type: 'command', command: `node ${quoted(path.join(plugin, 'hooks', 'bifrost-hook.mjs'))} agy`, timeout: 10 },
];
writeIfChanged(path.join(installed, 'plugin.json'), json({ name: 'bifrost', version }));
writeIfChanged(
  path.join(installed, 'hooks.json'),
  json({
    bifrost: {
      SessionStart: handler,
      PreInvocation: handler,
      PostToolUse: [{ matcher: '*', hooks: handler }],
      Stop: handler,
    },
  }),
);
const serversFile = path.join(gemini, 'config', 'mcp_config.json');
const servers = readJson(serversFile);
const bifrost = { command: 'node', args: [path.join(plugin, 'mcp', 'server.mjs')] };
if (JSON.stringify(servers.mcpServers?.bifrost) !== JSON.stringify(bifrost)) {
  writeIfChanged(serversFile, json({ ...servers, mcpServers: { ...servers.mcpServers, bifrost } }));
}
const skills = path.join(installed, 'skills');
const target = path.join(plugin, 'skills');
let linked;
try {
  linked = fs.readlinkSync(skills);
} catch {}
if (linked !== target) {
  fs.rmSync(skills, { recursive: true, force: true });
  fs.symlinkSync(target, skills);
}
