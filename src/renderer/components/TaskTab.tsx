import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { Task, TaskPr } from '../../shared/types';
import { useApp } from '../context/AppContext';
import { useKeymap } from '../context/KeymapContext';
import { requestArchive } from '../utils/archive';
import { taskReference } from '../utils/task-reference';
import AgentIcon, { AGENT_NAMES } from './AgentIcon';
import Highlight from './Highlight';
import Kbd from './Kbd';
import PinIcon from './PinIcon';
import PrPill from './PrPill';
import Spinner from './Spinner';

interface TaskTabProps {
  task: Task;
  repoName: string;
  isActive: boolean;
  onClick: () => void;
  onClose: () => void;
  onRename: (name: string) => void;
  onRegenerateTitle: () => Promise<void>;
  isPinned: boolean;
  onTogglePin: () => void;
  epicGroup?: boolean;
  search: string;
  isSelected: boolean;
  pr?: TaskPr;
}

function MenuItem({
  label,
  shortcut,
  danger,
  onClick,
}: {
  label: string;
  shortcut?: string;
  danger?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`flex w-full items-center gap-4 px-3 py-1.5 text-left text-xs hover:bg-surface-hover transition-colors ${
        danger ? 'text-danger' : 'text-primary'
      }`}
      onClick={onClick}
    >
      <span className="flex-1">{label}</span>
      {shortcut ? <Kbd>{shortcut}</Kbd> : null}
    </button>
  );
}

export default function TaskTab({
  task,
  repoName,
  isActive,
  onClick,
  onClose,
  onRename,
  onRegenerateTitle,
  isPinned,
  onTogglePin,
  epicGroup,
  search,
  isSelected,
  pr,
}: TaskTabProps) {
  const { state, dispatch } = useApp();
  const { getDisplayString } = useKeymap();
  const [editing, setEditing] = useState(false);
  const [editName, setEditName] = useState(task.name);
  const [showTooltip, setShowTooltip] = useState(false);
  const [tooltipPos, setTooltipPos] = useState<{ x: number; y: number } | null>(null);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const [regenerating, setRegenerating] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (editing) {
      inputRef.current?.select();
    }
  }, [editing]);

  // React to START_RENAME_TASK from keymap engine
  useEffect(() => {
    if (state.renamingTaskId === task.id) {
      dispatch({ type: 'CLEAR_RENAME_TASK' });
      startEdit();
    }
  }, [state.renamingTaskId]);

  const handleMouseEnter = () => {
    hoverTimer.current = setTimeout(() => {
      if (buttonRef.current) {
        const rect = buttonRef.current.getBoundingClientRect();
        // Assumes the tooltip's 5 lines (name, summary, branch, base, terminal
        // title) stay unwrapped; a long summary can make the actual height exceed this.
        const estimatedHeight = 100;
        const fitsBelow = rect.bottom + 4 + estimatedHeight <= window.innerHeight;
        const y = fitsBelow ? rect.bottom + 4 : rect.top - 4 - estimatedHeight;
        setTooltipPos({ x: rect.left, y });
      }
      setShowTooltip(true);
    }, 500);
  };

  const handleMouseLeave = () => {
    if (hoverTimer.current) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setShowTooltip(false);
  };

  useEffect(() => {
    if (!menuPos) return;
    const close = () => setMenuPos(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        close();
      }
    };
    window.addEventListener('mousedown', close);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [menuPos]);

  const startEdit = () => {
    setEditName(task.name);
    setEditing(true);
  };

  const handleRegenerate = async () => {
    setMenuPos(null);
    setRegenerating(true);
    try {
      await onRegenerateTitle();
    } finally {
      setRegenerating(false);
    }
  };

  const submitEdit = () => {
    setEditing(false);
    const trimmed = editName.trim();
    if (trimmed && trimmed !== task.name) {
      onRename(trimmed);
    }
  };

  if (editing) {
    return (
      <div className="flex items-center h-full px-1">
        <input
          ref={inputRef}
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') submitEdit();
            if (e.key === 'Escape') setEditing(false);
            e.stopPropagation();
          }}
          onBlur={submitEdit}
          className="px-1.5 py-0.5 bg-surface-hover border border-accent rounded-sm text-xs text-primary focus:outline-hidden focus:ring-1 focus:ring-accent w-full"
        />
      </div>
    );
  }

  // An in-place task works on the checked-out branch, so naming its base twice
  // says nothing; a task with no branch of its own has only a base to show.
  const branchLine = !task.branch
    ? `Base: ${task.baseBranch}`
    : task.branch === task.baseBranch
      ? `Branch: ${task.branch}`
      : `Branch: ${task.branch} · Base: ${task.baseBranch}`;

  // A session adopted from tmux runs whatever agent its caller named, if any.
  const agent = task.agent ?? (task.adopted ? undefined : 'claude');
  const tooltipLines = [
    task.name,
    task.summary,
    branchLine,
    agent && `Agent: ${AGENT_NAMES[agent]}`,
    task.machine && (task.unreachable ? `${task.machine} is not connected` : `Runs on ${task.machine}`),
  ].filter(Boolean) as string[];

  // Activity indicator: green pulse while Claude works, then a solid bar for a
  // turn that ended — blue where it finished, red where it failed or was cut off.
  const showPulse = task.claudeActive === true;
  const interrupted = task.interruptedAt != null;
  const showSolid = !showPulse && (task.hasUnread || interrupted) && !isActive;
  const failed = state.taskFailed[task.id] === true || interrupted;
  // The bar carries one colour at a time, so a task working on top of output
  // nobody has read yet holds the top of its pulse still to say so.
  const holdCap = showPulse && !isActive && task.hasUnread;
  const pinLabel = `${isPinned ? 'Unpin' : 'Pin'}${epicGroup ? ' epic' : ''}`;

  return (
    <>
      <button
        ref={buttonRef}
        className={`group relative flex w-full items-start gap-1 px-3 py-1.5 text-left transition-colors ${
          isActive ? 'bg-surface-alt text-primary' : 'hover:bg-surface-hover text-secondary'
        } ${isSelected ? 'ring-1 ring-inset ring-accent' : ''} ${task.status === 'stopped' || task.unreachable ? 'opacity-60' : ''}`}
        style={isActive ? { backgroundColor: 'color-mix(in srgb, var(--color-accent) 25%, transparent)' } : undefined}
        onClick={onClick}
        onMouseDown={(e) => {
          // Prevent the button from stealing focus so the terminal
          // keeps (or receives) focus when switching tabs.
          if (!editing) e.preventDefault();
        }}
        onDoubleClick={startEdit}
        onContextMenu={(e) => {
          e.preventDefault();
          setShowTooltip(false);
          setMenuPos({ x: e.clientX, y: e.clientY });
        }}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
      >
        <span className="mt-0.5 flex w-3.5 shrink-0 flex-col items-center gap-[3px]">
          <span
            aria-hidden="true"
            className={`grid size-3 place-items-center rounded-full text-[7px] font-semibold leading-none ${
              task.epic ? 'bg-accent text-white' : 'bg-surface-hover text-primary'
            }`}
          >
            {task.epic ? 'E' : 'T'}
          </span>
          {agent && (
            <span className="text-muted">
              <AgentIcon agent={agent} />
            </span>
          )}
        </span>
        {task.epic && <span className="sr-only">Epic</span>}
        <span className="flex flex-col min-w-0 flex-1 overflow-hidden group-hover:mask-r-from-[calc(100%-2rem)] group-hover:mask-r-to-[calc(100%-1.5rem)]">
          <span className="flex items-center gap-1.5">
            {regenerating ? <Spinner size="sm" /> : null}
            <span className="text-xs leading-tight truncate">
              <Highlight text={task.name} search={search} />
            </span>
          </span>
          <span className="flex items-center gap-1 pr-8 text-[10px] leading-tight text-muted">
            <span className="truncate">
              <Highlight text={repoName} search={search} />
            </span>
            {task.machine ? (
              <span className="shrink-0 rounded-sm bg-surface-alt px-1 text-secondary">{task.machine}</span>
            ) : null}
            {pr ? <PrPill pr={pr} onOpen={(url) => window.bifrost.openUrl(url)} /> : null}
          </span>
        </span>
        {/* Sits over the label, which masks its right edge on hover: the label
            is laid out at the full row width whatever these controls do. */}
        <span className="absolute right-3 top-0 bottom-0 flex items-center gap-0.5 invisible group-hover:visible">
          {/* biome-ignore lint/a11y/useSemanticElements: can't nest <button> inside parent <button> */}
          <span
            role="button"
            title={pinLabel}
            className={`transition-colors cursor-pointer ${
              isPinned ? 'text-accent hover:text-primary' : 'text-muted hover:text-primary'
            }`}
            onClick={(e) => {
              e.stopPropagation();
              onTogglePin();
            }}
            tabIndex={-1}
          >
            <PinIcon filled={isPinned} />
          </span>
          {/* biome-ignore lint/a11y/useSemanticElements: can't nest <button> inside parent <button> */}
          <span
            role="button"
            title="Close"
            className="text-muted hover:text-primary transition-colors cursor-pointer"
            onClick={(e) => {
              e.stopPropagation();
              onClose();
            }}
            tabIndex={-1}
          >
            &times;
          </span>
        </span>
        {showPulse && !isActive && (
          <span
            className={`activity-pulse absolute bottom-0 left-0 w-1 bg-success ${holdCap ? 'top-[7px]' : 'top-0'}`}
          />
        )}
        {holdCap && <span className="absolute top-0 left-0 h-1.5 w-1 bg-success" />}
        {showSolid && <span className={`absolute top-0 bottom-0 left-0 w-1 ${failed ? 'bg-danger' : 'bg-info'}`} />}
        {isActive && <span className="absolute top-0 bottom-0 left-0 w-1 bg-accent" />}
      </button>
      {showTooltip &&
        tooltipPos &&
        createPortal(
          <div
            className="fixed z-50 pointer-events-none bg-app border border-border-input rounded-sm px-2 py-1.5 shadow-lg max-w-xl"
            style={{ left: tooltipPos.x, top: tooltipPos.y }}
          >
            {tooltipLines.map((line, i) => (
              <div key={i} className={`text-xs ${i === 0 ? 'text-primary font-semibold' : 'text-secondary'}`}>
                {line}
              </div>
            ))}
          </div>,
          document.body,
        )}
      {menuPos &&
        createPortal(
          <div
            className="fixed z-50 bg-surface border border-border-input rounded-sm shadow-xl py-1 min-w-[180px]"
            style={{ left: menuPos.x, top: menuPos.y }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="w-full text-left px-3 py-1.5 text-xs text-primary hover:bg-surface-hover transition-colors"
              onClick={() => {
                setMenuPos(null);
                onTogglePin();
              }}
            >
              {pinLabel}
            </button>
            <button
              type="button"
              className="w-full text-left px-3 py-1.5 text-xs text-primary hover:bg-surface-hover transition-colors"
              onClick={handleRegenerate}
            >
              Regenerate title
            </button>
            <MenuItem
              label="Copy reference"
              shortcut={getDisplayString('action.copyRef')}
              onClick={() => {
                setMenuPos(null);
                const reference = taskReference(task, state.repos);
                if (!reference) {
                  dispatch({ type: 'SHOW_TOAST', message: 'No reference for this task' });
                  return;
                }
                navigator.clipboard.writeText(reference);
                dispatch({ type: 'SHOW_TOAST', message: `${reference} copied` });
              }}
            />
            {!task.machine &&
              !task.inPlace &&
              !task.isExternal &&
              (state.config?.machines ?? []).map((machine) => (
                <MenuItem
                  key={machine.name}
                  label={`Move to ${machine.name}`}
                  onClick={() => {
                    setMenuPos(null);
                    dispatch({ type: 'SHOW_TOAST', message: `Moving "${task.name}" to ${machine.name}…` });
                    window.bifrost
                      .transferTask(task.id, machine.name)
                      .then(() => dispatch({ type: 'SHOW_TOAST', message: `"${task.name}" runs on ${machine.name}` }))
                      .catch((err: Error) => dispatch({ type: 'SHOW_TOAST', message: `Move failed: ${err.message}` }));
                  }}
                />
              ))}
            <div className="my-1 border-t border-border-default" />
            <MenuItem
              label="Close"
              shortcut={getDisplayString('task.close')}
              onClick={() => {
                setMenuPos(null);
                onClose();
              }}
            />
            <MenuItem
              label="Archive"
              shortcut={getDisplayString('task.archive')}
              danger
              onClick={() => {
                setMenuPos(null);
                // Prompts when the worktree still holds work, archives when it does not.
                requestArchive(task.id, task.name, state, dispatch);
              }}
            />
          </div>,
          document.body,
        )}
    </>
  );
}
