// Forwards one hook's JSON from stdin to the Bifrost API, and prints what the agent should see.
// Usage: node bifrost-hook.mjs notify | prompt-submit | session-start | permission | agy
//
// The permission hook runs before every tool call, and node:http takes longer to load than the
// rest of this script runs. So it speaks HTTP over a plain socket. Bifrost's server answers an
// HTTP/1.0 request with one unchunked body and closes the connection. It drops a connection
// the client half-closes, which would lose an answer held open for the user, so the request
// leaves its side open.
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const MODES = {
  notify: { route: '/hook', timeout: 2000, enrich: true, print: () => false },
  // Codex rejects output that is not a hook answer, such as the API's {"ok":true}.
  'prompt-submit': {
    route: '/hook',
    timeout: 2000,
    enrich: true,
    print: (body) => body.includes('hookSpecificOutput'),
  },
  'session-start': { route: '/session-start', timeout: 2000, enrich: true, print: () => false },
  // Held open until the user answers in Bifrost.
  permission: { route: '/permission', timeout: 120_000, enrich: false, print: (body) => body !== '' },
};

const agy = process.argv[2] === 'agy';
if (!agy && !MODES[process.argv[2]]) process.exit(0);

let input;
try {
  input = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch {}
if (input === null || typeof input !== 'object') input = undefined;

let mode = MODES[process.argv[2]];
if (agy) {
  const claude = input && fromAgy(input);
  // Antigravity reads a JSON object from every hook.
  process.stdout.write(`${JSON.stringify(claude?.answer ?? {})}\n`);
  if (!claude?.mode) process.exit(0);
  mode = MODES[claude.mode];
  input = claude.input;
}
if (!input) process.exit(0);

let port = process.env.BIFROST_API_PORT;
if (!port) {
  try {
    port = fs.readFileSync(path.join(os.homedir(), '.bifrost', 'api-port'), 'utf8').trim();
  } catch {}
}
if (!port) process.exit(0);

if (mode.enrich) {
  input.bifrost_context = process.env.BIFROST_CONTEXT || 'code';
  if (process.env.BIFROST_TASK_ID) input.bifrost_task_id = process.env.BIFROST_TASK_ID;
}
const body = Buffer.from(JSON.stringify(input));

setTimeout(() => process.exit(0), mode.timeout).unref();
const socket = net.connect(Number(port), '127.0.0.1');
socket.on('error', () => process.exit(0));
let response = '';
socket.setEncoding('utf8');
socket.on('data', (chunk) => {
  response += chunk;
});
socket.on('end', () => {
  const split = response.indexOf('\r\n\r\n');
  const answer = split < 0 ? '' : response.slice(split + 4);
  if (mode.print(answer)) process.stdout.write(`${answer}\n`);
});
socket.write(
  `POST ${mode.route} HTTP/1.0\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n`,
);
socket.write(body);

/**
 * An Antigravity hook as the Claude hook it stands for, and the answer
 * Antigravity reads. A session Bifrost did not start gets an empty answer.
 */
function fromAgy(event) {
  if (!process.env.BIFROST_TASK_ID && !process.env.BIFROST_CONTEXT) return null;
  const base = { session_id: event.conversationId, cwd: event.cwd };
  switch (event.hookEventName) {
    case 'SessionStart':
      return {
        mode: 'session-start',
        input: { ...base, hook_event_name: 'SessionStart', source: 'startup' },
        answer: claudeRules(event.cwd),
      };
    // Antigravity calls the model several times a turn, and counts them from 0 in each.
    case 'PreInvocation':
      return event.invocationNum ? null : { mode: 'notify', input: { ...base, hook_event_name: 'UserPromptSubmit' } };
    case 'PostToolUse':
      return { mode: 'notify', input: { ...base, hook_event_name: 'PostToolUse', tool_name: event.toolCall?.name } };
    case 'Stop':
      return {
        mode: 'notify',
        input: { ...base, hook_event_name: event.terminationReason === 'USER_CANCELED' ? 'Interrupt' : 'Stop' },
      };
    default:
      return null;
  }
}

/**
 * Points a new Antigravity conversation at the repo's CLAUDE.md files, from
 * the workspace up to the repo's root. Antigravity reads only AGENTS.md and
 * GEMINI.md, and the message stays in the conversation it resumes.
 */
function claudeRules(cwd) {
  const files = [];
  for (let dir = cwd; dir; dir = path.dirname(dir) === dir ? '' : path.dirname(dir)) {
    const file = path.join(dir, 'CLAUDE.md');
    if (fs.existsSync(file)) files.unshift(file);
    if (fs.existsSync(path.join(dir, '.git'))) break;
  }
  if (!files.length) return {};
  const text = `This repository's instructions are in ${files.join(', ')}, written for Claude Code. Read them before you start, and follow them as you would an AGENTS.md.`;
  return { injectSteps: [{ systemMessage: { systemMessage: text } }] };
}
