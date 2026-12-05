import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PROMPT_DEFS } from '../../shared/default-prompts';
import type { AgentKind, BifrostConfig, ClaudeAccount, Machine } from '../../shared/types';
import { useApp } from '../context/AppContext';
import { useOverlayFocus } from '../hooks/useOverlayFocus';
import { TERMINAL_THEME_NAMES } from '../terminal-themes';
import { accountLabel, switchClaudeAccount } from '../utils/claude-account';
import { ctrlSymbol, isMac, modSymbol } from '../utils/platform';
import { matchesAllTerms } from '../utils/search';
import FormInput from './FormInput';
import FormSelect from './FormSelect';
import FormTextarea from './FormTextarea';
import Highlight from './Highlight';
import OverlayFooter from './OverlayFooter';
import OverlayHeader from './OverlayHeader';
import PillToggle from './PillToggle';
import PrimaryButton from './PrimaryButton';
import SectionHeader from './SectionHeader';

/** The terminals this platform offers; a choice from the other one shows as the first. */
const TERMINALS: { value: BifrostConfig['terminal']; label: string }[] = isMac
  ? [
      { value: 'Terminal', label: 'Terminal' },
      { value: 'iTerm', label: 'iTerm' },
      { value: 'Ghostty', label: 'Ghostty' },
      { value: 'Warp', label: 'Warp' },
    ]
  : [
      { value: 'auto', label: 'Auto' },
      { value: 'gnome-terminal', label: 'GNOME Terminal' },
      { value: 'konsole', label: 'Konsole' },
      { value: 'kitty', label: 'kitty' },
      { value: 'Ghostty', label: 'Ghostty' },
    ];

interface SettingDef {
  key: string;
  category: string;
  label: string;
  description?: string;
  tooltip?: string;
  render: (config: BifrostConfig, update: (updates: Partial<BifrostConfig>) => void) => React.ReactNode;
}

const CATEGORIES = ['Appearance', 'Agent', 'General', 'Machines', 'Macros', 'Slack'] as const;

export const AGENT_OPTIONS: Array<{ label: string; value: AgentKind }> = [
  { label: 'Claude', value: 'claude' },
  { label: 'Codex', value: 'codex' },
  { label: 'Copilot', value: 'copilot' },
  { label: 'Antigravity', value: 'agy' },
];

/** Categories drawn by an editor of their own rather than from buildSettings. */
const EDITOR_CATEGORIES: readonly string[] = ['Machines', 'Macros'];

/** Lists the accounts on mount and after a switch, since which one is current is the main process's to say. */
function ClaudeAccountSelect() {
  const { state, dispatch } = useApp();
  const [accounts, setAccounts] = useState<ClaudeAccount[]>([]);
  const reload = () => window.bifrost.listClaudeAccounts().then(setAccounts);
  useEffect(() => {
    void reload();
  }, []);
  const current = accounts.find((a) => a.current);
  return (
    <FormSelect
      value={current?.dir ?? ''}
      onChange={(e) => {
        const chosen = accounts.find((a) => (a.dir ?? '') === e.target.value);
        if (chosen && state.config) void switchClaudeAccount(chosen, state.config, state.tasks, dispatch).then(reload);
      }}
      className="px-2 py-1"
    >
      {accounts.map((a) => (
        <option key={a.dir ?? ''} value={a.dir ?? ''}>
          {accountLabel(a)}
        </option>
      ))}
    </FormSelect>
  );
}

function buildSettings(): SettingDef[] {
  return [
    {
      key: 'theme',
      category: 'Appearance',
      label: 'Theme',
      tooltip: 'Choose between dark and light UI theme, or follow the system setting.',
      render: (config, update) => (
        <PillToggle
          options={[
            { label: 'System', value: 'system' },
            { label: 'Dark', value: 'dark' },
            { label: 'Light', value: 'light' },
          ]}
          value={config.theme}
          onChange={(v) => update({ theme: v as BifrostConfig['theme'] })}
        />
      ),
    },
    {
      key: 'terminalTheme',
      category: 'Appearance',
      label: 'Terminal Theme',
      tooltip: 'Color scheme for xterm.js terminals. Independent of the UI theme.',
      render: (config, update) => (
        <FormSelect
          value={config.terminalTheme}
          onChange={(e) => update({ terminalTheme: e.target.value })}
          className="px-2 py-1"
        >
          {TERMINAL_THEME_NAMES.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </FormSelect>
      ),
    },
    {
      key: 'terminalRenderer',
      category: 'Appearance',
      label: 'Terminal Renderer',
      tooltip:
        'DOM is robust and avoids GPU atlas-ghosting (garbled cells until resize). WebGL is faster under heavy streaming but can exhibit that ghosting. Switching recreates open terminals.',
      render: (config, update) => (
        <PillToggle
          options={[
            { label: 'DOM', value: 'dom' },
            { label: 'WebGL', value: 'webgl' },
          ]}
          value={config.terminalRenderer ?? 'dom'}
          onChange={(v) => update({ terminalRenderer: v as NonNullable<BifrostConfig['terminalRenderer']> })}
        />
      ),
    },
    {
      key: 'fontSize',
      category: 'Appearance',
      label: 'Font Size',
      tooltip: 'Terminal font size in pixels. Affects all task terminals and dev terminals.',
      render: (config, update) => (
        <div className="flex items-center gap-2">
          <button
            onClick={() => update({ fontSize: Math.max(8, config.fontSize - 1) })}
            className="w-7 h-7 flex items-center justify-center rounded-sm bg-surface-alt text-secondary hover:bg-surface-hover text-sm transition-colors"
          >
            -
          </button>
          <span className="text-sm text-primary w-6 text-center tabular-nums">{config.fontSize}</span>
          <button
            onClick={() => update({ fontSize: Math.min(32, config.fontSize + 1) })}
            className="w-7 h-7 flex items-center justify-center rounded-sm bg-surface-alt text-secondary hover:bg-surface-hover text-sm transition-colors"
          >
            +
          </button>
        </div>
      ),
    },
    {
      key: 'fontFamily',
      category: 'Appearance',
      label: 'Font Family',
      tooltip: 'Monospace font used in terminals. Nerd Font variants include icons used by many CLI tools.',
      render: (config, update) => (
        <FormSelect
          value={config.fontFamily}
          onChange={(e) => update({ fontFamily: e.target.value })}
          className="px-2 py-1"
        >
          {[
            { label: 'MesloLGS NF', value: 'MesloLGS NF' },
            { label: 'JetBrains Mono NF', value: 'JetBrainsMono Nerd Font' },
            { label: 'Fira Code NF', value: 'FiraCode Nerd Font' },
            { label: 'Hack NF', value: 'Hack Nerd Font' },
            { label: 'Menlo', value: 'Menlo' },
            { label: 'Monaco', value: 'Monaco' },
          ].map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </FormSelect>
      ),
    },
    {
      key: 'fontWeight',
      category: 'Appearance',
      label: 'Font Weight',
      tooltip: 'Font weight from 100 (thin) to 900 (black). 300 is light, 400 is regular, 700 is bold.',
      render: (config, update) => (
        <div className="flex items-center gap-2">
          <input
            type="range"
            min={100}
            max={900}
            step={100}
            value={config.fontWeight}
            onChange={(e) => update({ fontWeight: Number(e.target.value) })}
            className="w-24 accent-accent"
          />
          <span className="text-sm text-primary w-6 text-center tabular-nums">{config.fontWeight}</span>
        </div>
      ),
    },
    {
      key: 'notifications',
      category: 'Appearance',
      label: 'Notifications',
      description: 'Sound, toast, and OS alerts when a task needs input',
      tooltip:
        'When enabled, background tasks that stop or need input trigger a system bell sound and a toast popup. Disable if you prefer to check task status manually.',
      render: (config, update) => (
        <ToggleSwitch checked={config.notifications !== false} onChange={(v) => update({ notifications: v })} />
      ),
    },
    {
      key: 'agent',
      category: 'Agent',
      label: 'Agent',
      tooltip:
        'The coding agent sessions on this machine start with, the console included. A running session moves to it on Restart sessions, and a task that switches agent hands its conversation over as text. A machine under Machines can run another.',
      render: (config, update) => (
        <PillToggle
          options={AGENT_OPTIONS}
          value={config.agent ?? 'claude'}
          onChange={(v) => update({ agent: v as AgentKind })}
        />
      ),
    },
    {
      key: 'oneshotAgent',
      category: 'Agent',
      label: 'Titles, summaries and walkthroughs',
      tooltip:
        'The agent Bifrost runs headless for task titles, summaries and walkthroughs, so it needs to be installed only where it is chosen. Off keeps task names as they were given, and leaves out summaries and walkthroughs. Messages relayed to a Claude session still go through Claude.',
      render: (config, update) => (
        <FormSelect
          value={config.oneshotAgent ?? ''}
          onChange={(e) => update({ oneshotAgent: (e.target.value || undefined) as BifrostConfig['oneshotAgent'] })}
          className="px-2 py-1"
        >
          <option value="">
            Same as sessions ({AGENT_OPTIONS.find((o) => o.value === (config.agent ?? 'claude'))?.label})
          </option>
          {AGENT_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
          <option value="off">Off</option>
        </FormSelect>
      ),
    },
    {
      key: 'claudeAccount',
      category: 'Agent',
      label: 'Claude Account',
      tooltip:
        'The Claude config dir sessions start with, here and on other machines: ~/.claude, or a ~/.claude-* dir logged in to another account. A running session moves to it on Restart sessions.',
      render: () => <ClaudeAccountSelect />,
    },
    {
      key: 'permissionMode',
      category: 'Agent',
      label: 'Permission Mode',
      tooltip:
        'Controls how Claude Code handles tool permissions.\n\nDefault: Claude asks before running tools that could modify files or execute commands.\n\nAuto Mode: An AI safety classifier reviews each tool call and auto-approves low-risk actions. High-risk actions are still blocked. Research preview.\n\nSandbox: Restricts file system and network access to a safe subset, reducing the need for manual approvals.\n\nSkip Permissions: Auto-approves all tool use without asking. Use with caution — Claude can run any command.',
      render: (config, update) => (
        <div className="flex flex-col gap-1.5 mt-1">
          {[
            { value: 'default' as const, label: 'Default' },
            { value: 'auto-mode' as const, label: 'Auto Mode', desc: 'AI classifier approves low-risk actions' },
            { value: 'sandbox' as const, label: 'Sandbox', desc: 'restricts file and network access' },
            { value: 'skip-permissions' as const, label: 'Skip Permissions', desc: 'auto-approve all tool use' },
          ].map((opt) => (
            <label key={opt.value} className="flex items-start gap-2 cursor-pointer group">
              <input
                type="radio"
                name="permissionMode"
                checked={config.permissionMode === opt.value}
                onChange={() => update({ permissionMode: opt.value })}
                className="mt-0.5 accent-accent"
              />
              <span className="text-sm text-secondary group-hover:text-primary transition-colors">
                {opt.label}
                {opt.desc && <span className="text-muted"> — {opt.desc}</span>}
              </span>
            </label>
          ))}
        </div>
      ),
    },
    {
      key: 'managePermissions',
      category: 'Agent',
      label: 'Manage permissions',
      description: 'Handle tool permission prompts in Bifrost instead of Claude Code',
      tooltip:
        'When enabled, tool permission prompts appear as a floating panel in Bifrost rather than in the terminal. You can allow/deny with keyboard shortcuts and persist rules across sessions.\n\nWhen disabled, Claude Code handles permissions natively in its own TUI.',
      render: (config, update) => (
        <ToggleSwitch checked={config.managePermissions} onChange={(v) => update({ managePermissions: v })} />
      ),
    },
    {
      key: 'hideTerminalOnSwitch',
      category: 'Agent',
      label: 'Hide terminal on switch',
      description: `${modSymbol}/ hides dev terminal when switching to the agent`,
      tooltip: `When you press ${modSymbol}/ to switch focus from the dev terminal to the agent pane, this setting also hides the dev terminal to give the agent the full screen. Press ${modSymbol}/ again to bring it back.`,
      render: (config, update) => (
        <ToggleSwitch checked={config.hideTerminalOnSwitch} onChange={(v) => update({ hideTerminalOnSwitch: v })} />
      ),
    },
    {
      key: 'agentTeams',
      category: 'Agent',
      label: 'Agent Teams',
      description: 'Enable experimental agent teams feature',
      tooltip:
        'Sets CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1 for new sessions. This enables Claude Code\u2019s built-in multi-agent coordination where subagents can run in parallel.',
      render: (config, update) => (
        <ToggleSwitch checked={config.agentTeams} onChange={(v) => update({ agentTeams: v })} />
      ),
    },
    {
      key: 'ide',
      category: 'General',
      label: 'IDE',
      tooltip: `Which IDE to open when you press ${modSymbol}O. VS Code uses the "code" CLI, IntelliJ uses the "idea" CLI, Zed uses the "zed" CLI. The IDE opens the task\u2019s worktree directory.`,
      render: (config, update) => (
        <PillToggle
          options={[
            { value: 'code' as const, label: 'VS Code' },
            { value: 'idea' as const, label: 'IntelliJ' },
            { value: 'zed' as const, label: 'Zed' },
          ]}
          value={config.ide}
          onChange={(v) => update({ ide: v })}
          size="md"
        />
      ),
    },
    {
      key: 'terminal',
      category: 'General',
      label: 'Terminal',
      tooltip:
        'Which terminal to open when clicking the worktree path in the status bar. Opens a new window at the task\u2019s worktree directory. On Linux, Auto tries $TERMINAL, x-terminal-emulator, GNOME Terminal, Konsole and xterm.',
      render: (config, update) => (
        <PillToggle
          options={TERMINALS}
          value={TERMINALS.some((t) => t.value === config.terminal) ? config.terminal : TERMINALS[0].value}
          onChange={(v) => update({ terminal: v })}
          size="md"
        />
      ),
    },
    {
      key: 'showTips',
      category: 'General',
      label: 'Show tips on welcome screen',
      description: 'Display a rotating tip on the welcome screen',
      tooltip:
        'Shows a random keyboard shortcut or workflow tip on the welcome screen when no tasks are open. Click the tip to cycle through them.',
      render: (config, update) => (
        <ToggleSwitch checked={config.showTips !== false} onChange={(v) => update({ showTips: v })} />
      ),
    },
    {
      key: 'changeFeedAttributedOnly',
      category: 'General',
      label: 'Change feed: only attributed edits',
      description: 'Show a file change only if one of the agent\u2019s commands was running',
      tooltip:
        'The feed reads the worktree to catch edits made through the shell, which leave no tool call. With this on, a change is shown only while one of the session\u2019s own commands was running, which keeps out editor saves, formatters and build output \u2014 at the cost of dropping a write that lands after its command exits.',
      render: (config, update) => (
        <ToggleSwitch
          checked={config.changeFeedAttributedOnly !== false}
          onChange={(v) => update({ changeFeedAttributedOnly: v })}
        />
      ),
    },
    {
      key: 'radio-channels',
      category: 'General',
      label: 'Radio channels file',
      description: 'A JSON list of stations, each with a name and a stream url, such as dhr’s channels.json',
      tooltip: 'Set, it puts a radio player under the task list. The file is read again on every switch of station.',
      render: (config, update) => (
        <FormInput
          type="text"
          value={config.radio?.channelsFile ?? ''}
          onChange={(e) => update({ radio: { ...config.radio, channelsFile: e.target.value.trim() || undefined } })}
          placeholder="~/git/dhr/channels.json"
          className="px-2 py-1 w-64 font-mono"
        />
      ),
    },
    {
      key: 'slack-enabled',
      category: 'Slack',
      label: 'Enabled',
      description: 'Monitor Slack for emoji reactions',
      render: (config, update) => (
        <ToggleSwitch
          checked={config.slack?.enabled ?? false}
          onChange={(v) => update({ slack: { ...config.slack, enabled: v } } as Partial<BifrostConfig>)}
        />
      ),
    },
    {
      key: 'slack-clientId',
      category: 'Slack',
      label: 'Client ID',
      description: 'Slack app Client ID',
      render: (config, update) => (
        <FormInput
          type="text"
          value={config.slack?.clientId ?? ''}
          onChange={(e) => update({ slack: { ...config.slack, clientId: e.target.value } } as Partial<BifrostConfig>)}
          className="px-2 py-1 w-48"
        />
      ),
    },
    {
      key: 'slack-clientSecret',
      category: 'Slack',
      label: 'Client Secret',
      description: 'Slack app Client Secret',
      render: (config, update) => (
        <FormInput
          type="password"
          value={config.slack?.clientSecret ?? ''}
          onChange={(e) =>
            update({ slack: { ...config.slack, clientSecret: e.target.value } } as Partial<BifrostConfig>)
          }
          className="px-2 py-1 w-48"
        />
      ),
    },
    {
      key: 'slack-connect',
      category: 'Slack',
      label: 'Connection',
      render: (config, update) => {
        if (config.slack?.userToken) {
          return (
            <div className="flex items-center gap-2">
              <span className="text-sm text-success">Connected ✓</span>
              <button
                onClick={async () => {
                  await window.bifrost.disconnectSlack();
                  const fresh = await window.bifrost.loadConfig();
                  update(fresh);
                }}
                className="text-xs text-danger hover:brightness-125 underline"
              >
                Disconnect
              </button>
            </div>
          );
        }
        return (
          <PrimaryButton
            size="sm"
            onClick={async () => {
              try {
                await window.bifrost.startSlackOAuth();
                const fresh = await window.bifrost.loadConfig();
                update(fresh);
              } catch (err) {
                console.error('OAuth failed:', err);
              }
            }}
            disabled={!config.slack?.clientId || !config.slack?.clientSecret}
          >
            Connect to Slack
          </PrimaryButton>
        );
      },
    },
    {
      key: 'slack-reactions',
      category: 'Slack',
      label: 'Reactions',
      description: 'Emoji names to watch for (without colons)',
      render: (config, update) => (
        <FormInput
          type="text"
          value={(config.slack?.reactions ?? []).join(', ')}
          onChange={(e) =>
            update({
              slack: {
                ...config.slack,
                reactions: e.target.value
                  .split(',')
                  .map((s) => s.trim())
                  .filter(Boolean),
              },
            } as Partial<BifrostConfig>)
          }
          className="px-2 py-1 w-48"
          placeholder="bifrost, robot_face"
        />
      ),
    },
  ];
}

function PromptEditor({
  config,
  updateConfig,
  selectedPrompt,
  setSelectedPrompt,
  search,
}: {
  config: BifrostConfig;
  updateConfig: (updates: Partial<BifrostConfig>) => void;
  selectedPrompt: string | null;
  setSelectedPrompt: (key: string | null) => void;
  search: string;
}) {
  const promptDefs = search.trim()
    ? PROMPT_DEFS.filter((p) => matchesAllTerms(`${p.name} ${p.description} Prompts`, search))
    : PROMPT_DEFS;
  const selected = PROMPT_DEFS.find((p) => p.key === selectedPrompt);
  const currentValue = selected ? config.prompts?.[selected.key] || '' : '';
  const isCustom = selected ? !!config.prompts?.[selected.key] : false;

  const handleSave = (value: string) => {
    if (!selected) return;
    const trimmed = value.trim();
    const prompts = { ...config.prompts };
    if (trimmed && trimmed !== selected.defaultValue.trim()) {
      prompts[selected.key] = trimmed;
    } else {
      delete prompts[selected.key];
    }
    updateConfig({ prompts });
  };

  const handleRevert = () => {
    if (!selected) return;
    const prompts = { ...config.prompts };
    delete prompts[selected.key];
    updateConfig({ prompts });
  };

  return (
    <div className="mt-6">
      <SectionHeader className="mb-2">Prompts</SectionHeader>
      <div className="border border-border-input rounded-sm overflow-hidden">
        <table className="w-full text-sm">
          <tbody>
            {promptDefs.map((p) => {
              const isActive = selectedPrompt === p.key;
              const hasCustom = !!config.prompts?.[p.key];
              return (
                <tr
                  key={p.key}
                  onClick={() => setSelectedPrompt(isActive ? null : p.key)}
                  className={`cursor-pointer transition-colors ${
                    isActive ? 'bg-surface-alt' : 'hover:bg-surface-hover'
                  }`}
                >
                  <td className="px-3 py-2">
                    <div className="flex items-center gap-2">
                      <span className="text-primary">
                        <Highlight text={p.name} search={search} />
                      </span>
                      {hasCustom && (
                        <span className="text-[10px] px-1.5 py-0.5 rounded-sm bg-accent/20 text-accent">custom</span>
                      )}
                    </div>
                    <p className="text-xs text-muted">
                      <Highlight text={p.description} search={search} />
                    </p>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {selected && (
        <div className="mt-3">
          <div className="flex items-center justify-between mb-1">
            <label className="text-xs text-secondary">{selected.name} prompt</label>
            <button
              onClick={handleRevert}
              disabled={!isCustom}
              className="text-xs text-danger hover:brightness-125 disabled:opacity-30 disabled:cursor-not-allowed transition-colors"
            >
              Revert to default
            </button>
          </div>
          <FormTextarea
            value={currentValue || selected.defaultValue}
            onChange={(e) => handleSave(e.target.value)}
            rows={12}
            className="w-full text-xs font-mono p-2 resize-y"
          />
        </div>
      )}
    </div>
  );
}

function MacroEditor({
  config,
  updateConfig,
}: {
  config: BifrostConfig;
  updateConfig: (updates: Partial<BifrostConfig>) => void;
}) {
  const macros = config.macros ?? [];
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [editName, setEditName] = useState('');
  const [editText, setEditText] = useState('');

  const startEdit = (idx: number) => {
    const m = macros[idx];
    setEditIdx(idx);
    setEditName(m.name);
    setEditText(m.text);
  };

  const startAdd = () => {
    setEditIdx(macros.length);
    setEditName('');
    setEditText('');
  };

  const save = () => {
    if (!editName.trim() || !editText.trim()) return;
    const updated = [...macros];
    updated[editIdx!] = { name: editName.trim(), text: editText.trim() };
    updateConfig({ macros: updated });
    setEditIdx(null);
  };

  const remove = (idx: number) => {
    const updated = macros.filter((_, i) => i !== idx);
    updateConfig({ macros: updated.length > 0 ? updated : undefined });
    if (editIdx === idx) setEditIdx(null);
  };

  return (
    <div className="mt-2">
      <div className="border border-border-input rounded-sm overflow-hidden">
        {macros.length === 0 && editIdx === null && (
          <div className="text-sm text-muted text-center py-4">No macros configured</div>
        )}
        {macros.map((m, idx) => (
          <div
            key={idx}
            onClick={() => startEdit(idx)}
            className={`flex items-center gap-3 px-3 py-2 cursor-pointer transition-colors ${
              editIdx === idx ? 'bg-surface-alt' : 'hover:bg-surface-hover'
            }`}
          >
            <span className="text-sm text-primary flex-1">{m.name}</span>
            <span className="text-xs text-muted truncate max-w-[200px]">{m.text}</span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                remove(idx);
              }}
              className="text-xs text-danger hover:brightness-125 transition-colors"
            >
              &times;
            </button>
          </div>
        ))}
      </div>
      {editIdx !== null ? (
        <div className="mt-3 space-y-2">
          <FormInput
            autoFocus
            value={editName}
            onChange={(e) => setEditName(e.target.value)}
            placeholder="Name"
            className="w-full px-2 py-1"
          />
          <FormInput
            value={editText}
            onChange={(e) => setEditText(e.target.value)}
            placeholder="Text to send (e.g. /handoff)"
            className="w-full px-2 py-1 font-mono"
            onKeyDown={(e) => {
              if (e.key === 'Enter') save();
            }}
          />
          <div className="flex gap-2">
            <PrimaryButton size="sm" onClick={save}>
              Save
            </PrimaryButton>
            <button
              onClick={() => setEditIdx(null)}
              className="text-xs text-secondary hover:text-primary transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button onClick={startAdd} className="mt-2 text-xs text-accent-hover hover:brightness-125 transition-colors">
          + Add macro
        </button>
      )}
      <p className="mt-2 text-xs text-muted">
        Type a macro's name at a terminal's prompt, or the start of it, and press {ctrlSymbol}Space to put the macro's
        text in its place. Pressing it again goes through the other macros whose names start the same way, then back to
        what you typed.
      </p>
    </div>
  );
}

function ToggleSwitch({ checked, onChange }: { checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <button
      onClick={() => onChange(!checked)}
      className={`relative w-10 h-5 rounded-full transition-colors shrink-0 ${
        checked ? 'bg-accent' : 'bg-surface-hover'
      }`}
    >
      <span
        className={`absolute top-0.5 left-0.5 w-4 h-4 rounded-full bg-white transition-transform ${
          checked ? 'translate-x-5' : ''
        }`}
      />
    </button>
  );
}

function MachineEditor({
  config,
  updateConfig,
}: {
  config: BifrostConfig;
  updateConfig: (updates: Partial<BifrostConfig>) => void;
}) {
  const machines = config.machines ?? [];
  const [editIdx, setEditIdx] = useState<number | null>(null);
  const [editName, setEditName] = useState('');
  const [editHost, setEditHost] = useState('');
  const [error, setError] = useState<string | null>(null);

  const startEdit = (idx: number) => {
    setEditIdx(idx);
    setEditName(machines[idx].name);
    setEditHost(machines[idx].host);
    setError(null);
  };

  const startAdd = () => {
    setEditIdx(machines.length);
    setEditName('');
    setEditHost('');
    setError(null);
  };

  const save = () => {
    const name = editName.trim();
    const host = editHost.trim();
    // The name becomes a file name and is what a prompt says, so it stays a plain word.
    if (!/^[a-z0-9][a-z0-9-]*$/i.test(name)) return setError('Name: letters, digits and hyphens');
    if (!host || /\s/.test(host)) return setError('SSH host: one host name, as ssh takes it');
    if (machines.some((m, i) => i !== editIdx && m.name === name)) return setError(`"${name}" is taken`);
    const updated = [...machines];
    updated[editIdx!] = { ...machines[editIdx!], name, host } satisfies Machine;
    updateConfig({ machines: updated });
    setEditIdx(null);
  };

  const remove = (idx: number) => {
    const updated = machines.filter((_, i) => i !== idx);
    updateConfig({ machines: updated.length > 0 ? updated : undefined });
    if (editIdx === idx) setEditIdx(null);
  };

  return (
    <div className="mt-2">
      <div className="border border-border-input rounded-sm overflow-hidden">
        {machines.length === 0 && editIdx === null && (
          <div className="text-sm text-muted text-center py-4">No machines configured</div>
        )}
        {machines.map((m, idx) => (
          <div
            key={m.name}
            onClick={() => startEdit(idx)}
            className={`flex items-center gap-3 px-3 py-2 cursor-pointer transition-colors ${
              editIdx === idx ? 'bg-surface-alt' : 'hover:bg-surface-hover'
            }`}
          >
            <span className="text-sm text-primary flex-1">{m.name}</span>
            <span className="text-xs text-muted font-mono truncate max-w-[240px]">{m.host}</span>
            {/* The switch sits in the row, whose own click starts an edit. */}
            <span className="flex items-center gap-1.5 text-xs text-secondary" onClick={(e) => e.stopPropagation()}>
              Sync setup
              <ToggleSwitch
                checked={m.sync === true}
                onChange={(on) =>
                  updateConfig({ machines: machines.map((x, i) => (i === idx ? { ...x, sync: on } : x)) })
                }
              />
            </span>
            <span className="flex items-center gap-1.5 text-xs text-secondary" onClick={(e) => e.stopPropagation()}>
              <FormSelect
                value={m.agent ?? ''}
                onChange={(e) => {
                  const agent = (e.target.value || undefined) as AgentKind | undefined;
                  updateConfig({ machines: machines.map((x, i) => (i === idx ? { ...x, agent } : x)) });
                }}
                className="px-1 py-0.5 text-xs"
              >
                <option value="">Agent as here</option>
                {AGENT_OPTIONS.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </FormSelect>
            </span>
            <span className="flex items-center gap-1.5 text-xs text-secondary" onClick={(e) => e.stopPropagation()}>
              Run Bifrost there
              <ToggleSwitch
                checked={m.instance === true}
                onChange={(on) =>
                  updateConfig({ machines: machines.map((x, i) => (i === idx ? { ...x, instance: on } : x)) })
                }
              />
            </span>
            <button
              onClick={(e) => {
                e.stopPropagation();
                remove(idx);
              }}
              className="text-xs text-danger hover:brightness-125 transition-colors"
            >
              &times;
            </button>
          </div>
        ))}
      </div>
      {editIdx !== null ? (
        <div className="mt-3 space-y-2">
          <div className="flex gap-2">
            <FormInput
              autoFocus
              value={editName}
              onChange={(e) => setEditName(e.target.value)}
              placeholder="Name (e.g. gpu-box)"
              className="w-40 px-2 py-1"
            />
            <FormInput
              value={editHost}
              onChange={(e) => setEditHost(e.target.value)}
              placeholder="SSH host (e.g. gpu-box.example.com)"
              className="flex-1 px-2 py-1 font-mono"
              onKeyDown={(e) => {
                if (e.key === 'Enter') save();
              }}
            />
          </div>
          {error && <p className="text-xs text-danger">{error}</p>}
          <div className="flex gap-2">
            <PrimaryButton size="sm" onClick={save}>
              Save
            </PrimaryButton>
            <button
              onClick={() => setEditIdx(null)}
              className="text-xs text-secondary hover:text-primary transition-colors"
            >
              Cancel
            </button>
          </div>
        </div>
      ) : (
        <button onClick={startAdd} className="mt-2 text-xs text-accent-hover hover:brightness-125 transition-colors">
          + Add machine
        </button>
      )}
      <div className="mt-3">
        <span className="text-xs text-secondary">Also synced to machines with Sync setup on, one path per line</span>
        <FormTextarea
          defaultValue={(config.syncPaths ?? []).join('\n')}
          onBlur={(e) => {
            const paths = e.target.value
              .split('\n')
              .map((line) => line.trim())
              .filter(Boolean);
            updateConfig({ syncPaths: paths.length > 0 ? paths : undefined });
          }}
          placeholder="~/.local/bin/gw"
          rows={3}
          className="mt-1 w-full px-2 py-1 font-mono"
        />
      </div>
      <div className="mt-3">
        <span className="text-xs text-secondary">
          Dotfiles repo with home as its work tree. Machines with Sync setup on clone its skills, agents, commands and
          status line
        </span>
        <FormInput
          defaultValue={config.dotfiles ?? ''}
          onBlur={(e) => updateConfig({ dotfiles: e.target.value.trim() || undefined })}
          placeholder="~/.dotfiles"
          className="mt-1 w-full px-2 py-1 font-mono"
        />
      </div>
      <p className="mt-2 text-xs text-muted">
        A task runs on one of these when its prompt names it. Any host ssh reaches without a password works, with Claude
        logged in there and git, tmux and node installed.
      </p>
    </div>
  );
}

export default function SettingsOverlay() {
  const { state, dispatch } = useApp();
  const overlayRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const config = state.config;
  const [search, setSearch] = useState('');
  const [activeCategory, setActiveCategory] = useState<string>(CATEGORIES[0]);
  const [selectedPrompt, setSelectedPrompt] = useState<string | null>(null);

  const settings = useMemo(() => buildSettings(), []);

  useOverlayFocus(searchRef);

  const close = () => dispatch({ type: 'TOGGLE_SETTINGS' });

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      const tag = (e.target as HTMLElement).tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        (e.target as HTMLElement).blur();
        overlayRef.current?.focus();
      } else {
        close();
      }
      return;
    }

    // Arrow keys navigate categories when not in an input
    const tag = (e.target as HTMLElement).tagName;
    if (tag !== 'INPUT' && tag !== 'TEXTAREA' && tag !== 'SELECT') {
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        e.preventDefault();
        const curIdx = visibleCategories.indexOf(activeCategory);
        const step = e.key === 'ArrowDown' ? 1 : visibleCategories.length - 1;
        const nextCat = visibleCategories[(curIdx + step) % visibleCategories.length];
        scrollToCategory(nextCat);
      }
    }
  };

  const updateConfig = async (updates: Partial<typeof config>) => {
    if (!config) return;
    const newConfig = { ...config, ...updates };
    await window.bifrost.saveConfig(newConfig);
    dispatch({ type: 'SET_CONFIG', config: newConfig });
  };

  const filteredSettings = useMemo(() => {
    if (!search.trim()) return settings;
    return settings.filter((s) => matchesAllTerms(`${s.label} ${s.description ?? ''} ${s.category}`, search));
  }, [settings, search]);

  const visibleCategories = useMemo(() => {
    if (search.trim()) {
      return [...new Set(filteredSettings.map((s) => s.category))];
    }
    return [...CATEGORIES];
  }, [filteredSettings, search]);

  const categoryRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const scrollToCategory = (cat: string) => {
    setActiveCategory(cat);
    categoryRefs.current[cat]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  if (!config) return null;

  return (
    <div
      ref={overlayRef}
      tabIndex={-1}
      className="absolute inset-0 z-20 flex items-center justify-center bg-overlay focus:outline-hidden"
      onClick={close}
      onKeyDown={handleKeyDown}
    >
      <div
        className="bg-surface rounded-lg border border-border-input w-[720px] flex flex-col shadow-xl max-h-[80vh]"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <OverlayHeader title="Settings" onClose={close}>
          <FormInput
            ref={searchRef}
            type="text"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Search settings..."
            className="px-2 py-1 w-48"
          />
        </OverlayHeader>

        {/* Body */}
        <div className="flex flex-1 min-h-0">
          {/* Left nav */}
          <div className="w-[140px] shrink-0 border-r border-border-default py-2">
            {visibleCategories.map((cat) => (
              <button
                key={cat}
                onClick={() => scrollToCategory(cat)}
                className={`w-full text-left px-4 py-1.5 text-sm ${
                  activeCategory === cat
                    ? 'text-accent-hover bg-surface-alt/50'
                    : 'text-secondary hover:text-primary hover:bg-surface-alt/30 transition-colors'
                }`}
              >
                {cat}
              </button>
            ))}
          </div>

          {/* Right pane */}
          <div className="flex-1 overflow-y-auto p-4 space-y-6">
            {visibleCategories.map((cat) => {
              const catSettings = filteredSettings.filter((s) => s.category === cat);
              if (catSettings.length === 0 && !EDITOR_CATEGORIES.includes(cat)) return null;
              return (
                <div
                  key={cat}
                  ref={(el) => {
                    categoryRefs.current[cat] = el;
                  }}
                >
                  <SectionHeader className="mb-3">{cat}</SectionHeader>
                  <div className="space-y-4">
                    {catSettings.map((setting) => (
                      <div key={setting.key} className="flex items-start justify-between gap-4">
                        <div className="min-w-0 group/tip relative">
                          <label className="text-sm text-secondary flex items-center gap-1.5">
                            <Highlight text={setting.label} search={search} />
                            {setting.tooltip && (
                              <span className="text-faint hover:text-secondary cursor-help text-xs transition-colors">
                                &#9432;
                              </span>
                            )}
                          </label>
                          {setting.description && (
                            <p className="text-xs text-muted">
                              <Highlight text={setting.description} search={search} />
                            </p>
                          )}
                          {setting.tooltip && (
                            <div className="hidden group-hover/tip:block absolute left-0 top-full mt-1 z-50 bg-app border border-border-input rounded-sm px-3 py-2 shadow-lg w-96 whitespace-pre-line text-xs text-secondary leading-relaxed">
                              {setting.tooltip}
                            </div>
                          )}
                        </div>
                        {setting.render(config, updateConfig)}
                      </div>
                    ))}
                  </div>
                  {cat === 'Macros' && (!search.trim() || matchesAllTerms('Macros', search)) && (
                    <MacroEditor config={config} updateConfig={updateConfig} />
                  )}
                  {cat === 'Machines' && (!search.trim() || matchesAllTerms('Machines ssh remote', search)) && (
                    <MachineEditor config={config} updateConfig={updateConfig} />
                  )}
                  {cat === 'Agent' &&
                    (!search.trim() ||
                      PROMPT_DEFS.some((p) => matchesAllTerms(`${p.name} ${p.description} Prompts`, search))) && (
                      <PromptEditor
                        config={config}
                        updateConfig={updateConfig}
                        selectedPrompt={selectedPrompt}
                        setSelectedPrompt={setSelectedPrompt}
                        search={search}
                      />
                    )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Footer */}
        <OverlayFooter>
          <span className="text-xs text-faint">&uarr;&darr; categories &middot; type to search &middot; Esc close</span>
        </OverlayFooter>
      </div>
    </div>
  );
}
