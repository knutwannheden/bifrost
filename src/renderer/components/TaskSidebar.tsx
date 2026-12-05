import { useEffect, useRef, useState } from 'react';
import type { Task, TaskPr } from '../../shared/types';
import { useApp } from '../context/AppContext';
import { useKeymap } from '../context/KeymapContext';
import { useFlipList } from '../hooks/useFlipList';
import { terminalRegistry } from '../hooks/useTerminal';
import { nextActiveTaskId } from '../utils/next-active-task';
import { repoDisplayName, repoNameFromWorktree } from '../utils/paths';
import { matchesTaskSearch } from '../utils/search';
import { taskSections } from '../utils/task-groups';
import CloseButton from './CloseButton';
import FormInput from './FormInput';
import Kbd from './Kbd';
import RadioPlayer from './RadioPlayer';
import TaskTab from './TaskTab';

const DEFAULT_WIDTH = 240;
// Anything older than the current week starts folded, so dormant work costs
// one line per group rather than one line per task.
const DEFAULT_COLLAPSED = ['This week', 'Last week', 'This month', 'Older'];

/** A subtask's indent by depth, held at three steps so a long chain keeps its titles readable. */
const INDENTS = ['', 'pl-5', 'pl-10', 'pl-15'];
/** The fold arrow sits in the row's left padding, past the indent and the activity bar. */
const ARROW_OFFSETS = ['left-1', 'left-6', 'left-11', 'left-16'];

export default function TaskSidebar() {
  const { state, dispatch } = useApp();
  const [prs, setPrs] = useState<Record<string, TaskPr>>({});
  const [dragWidth, setDragWidth] = useState<number | null>(null);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState(0);
  const [filterFocused, setFilterFocused] = useState(false);
  const filterRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const filterShortcut = useKeymap().getDisplayString('nav.filterTasks');
  const closedShortcut = useKeymap().getDisplayString('nav.toggleClosedTasks');

  useEffect(() => {
    let cancelled = false;
    const load = () => {
      // Main answers from a per-repo cache, so this costs a `gh` call only
      // once its refresh window has passed.
      window.bifrost.getTaskPrs().then((p) => {
        if (!cancelled) setPrs(p);
      });
    };
    load();
    const timer = setInterval(load, 30_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, []);

  // The nonce starts at 0, so the box is only focused on a deliberate request.
  useEffect(() => {
    if (state.sidebarFilterFocus === 0) return;
    filterRef.current?.focus();
    filterRef.current?.select();
  }, [state.sidebarFilterFocus]);

  const config = state.config;
  const collapsed = config?.collapsedBuckets ?? DEFAULT_COLLAPSED;
  const hideClosed = config?.hideClosedTasks ?? false;
  const width = config?.sidebarWidth ?? DEFAULT_WIDTH;

  const openTasks = state.tasks.filter((t) => t.status !== 'archived');

  const repoNameFor = (task: Task) => {
    const repo = state.repos.find((r) => r.id === task.repoId);
    return repo ? repoDisplayName(repo) : repoNameFromWorktree(task.worktreePath);
  };

  const filtering = filter.trim().length > 0;
  const matchedIds = filtering
    ? new Set(
        openTasks
          // The PR number lives beside the task, not on it, so it is passed in.
          // Written with its hash so both 8559 and #8559 find the same task.
          .filter((t) => matchesTaskSearch(t, repoNameFor(t), filter, prs[t.id] ? `#${prs[t.id].number}` : ''))
          .map((t) => t.id),
      )
    : null;
  const pinnedIds = config?.pinnedTaskIds ?? [];
  const sections = taskSections(openTasks, {
    pinnedIds,
    collapsedBuckets: collapsed,
    expandedTaskIds: state.expandedTaskIds,
    activeTaskId: state.activeTaskId,
    matchedIds,
    hideClosed,
  });
  const visibleTaskIds = sections.flatMap(({ rows }) => rows.map(({ task }) => task.id));
  const epicIds = new Set(openTasks.filter((task) => task.epic).map((task) => task.id));
  useFlipList(
    listRef,
    sections.map(({ bucket, rows }) => `${bucket}:${rows.map(({ task }) => task.id).join(',')}`).join('|'),
  );

  const toggle = (bucket: string) => {
    const next = collapsed.includes(bucket) ? collapsed.filter((b) => b !== bucket) : [...collapsed, bucket];
    if (config) {
      const updated = { ...config, collapsedBuckets: next };
      dispatch({ type: 'SET_CONFIG', config: updated });
      window.bifrost.saveConfig(updated);
    }
  };

  // The active task's row is listed whether or not it matches, and it usually
  // sorts first, so the cursor starts on the first real match instead.
  const firstMatch = matchedIds
    ? Math.max(
        0,
        visibleTaskIds.findIndex((id) => matchedIds.has(id)),
      )
    : 0;
  // The cursor only means something while the box has focus.
  const selectedId = filterFocused ? visibleTaskIds[Math.min(selected, visibleTaskIds.length - 1)] : undefined;
  useEffect(() => {
    setSelected(firstMatch);
  }, [filter]);

  const togglePin = (rootId: string, groupPins: string[]) => {
    const next = groupPins.length > 0 ? pinnedIds.filter((id) => !groupPins.includes(id)) : [...pinnedIds, rootId];
    if (config) {
      const updated = { ...config, pinnedTaskIds: next };
      dispatch({ type: 'SET_CONFIG', config: updated });
      window.bifrost.saveConfig(updated);
    }
  };

  const toggleClosed = () => {
    if (config) {
      const updated = { ...config, hideClosedTasks: !hideClosed };
      dispatch({ type: 'SET_CONFIG', config: updated });
      window.bifrost.saveConfig(updated);
    }
  };

  useEffect(() => {
    dispatch({ type: 'SET_VISIBLE_TASK_IDS', taskIds: visibleTaskIds });
  }, [visibleTaskIds.join(',')]);

  // TaskSidebar unmounts rather than hiding via CSS when the sidebar is toggled
  // off, so clearing the published order here re-engages the keymap's fallback.
  useEffect(() => {
    return () => {
      dispatch({ type: 'SET_VISIBLE_TASK_IDS', taskIds: [] });
    };
  }, []);

  /** Opening a task is what the filter was for, so the list goes back to all of them. */
  const openTask = (taskId: string) => {
    dispatch({ type: 'SET_ACTIVE_TASK', taskId });
    setFilter('');
  };

  const returnFocusToTerminal = () => {
    filterRef.current?.blur();
    const taskId = state.activeTaskId;
    if (!taskId) return;
    const ps = state.paneStates[taskId];
    terminalRegistry.get(ps?.focusedPane === 'dev' && ps.devSessionId ? ps.devSessionId : taskId)?.focus();
  };

  if (openTasks.length === 0) return null;

  return (
    <div
      className="relative flex flex-col shrink-0 bg-surface border-r border-border-default"
      style={{ width: dragWidth ?? width }}
    >
      <div className="p-2 border-b border-border-default flex items-center gap-1">
        <div className="relative flex-1 min-w-0">
          <FormInput
            ref={filterRef}
            value={filter}
            placeholder="Filter tasks…"
            className="w-full px-2 py-1 pr-11 text-xs"
            onChange={(e) => setFilter(e.target.value)}
            onFocus={() => setFilterFocused(true)}
            onBlur={() => setFilterFocused(false)}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                const count = visibleTaskIds.length;
                if (count > 0) {
                  const step = e.key === 'ArrowDown' ? 1 : -1;
                  setSelected((i) => (Math.min(i, count - 1) + step + count) % count);
                }
              } else if (e.key === 'Enter') {
                if (selectedId) openTask(selectedId);
                else setFilter('');
                returnFocusToTerminal();
              } else if (e.key === 'Escape') {
                // Tested against the raw value so trailing whitespace still
                // counts as something to clear before focus leaves.
                if (filter) setFilter('');
                else returnFocusToTerminal();
              }
              // Modified strokes stay with the global keymap (Cmd+B, tab switching);
              // bare keys and F2 belong to the filter.
              if (!e.metaKey && !e.ctrlKey) e.stopPropagation();
            }}
          />
          {/* One slot: the shortcut while there is nothing to clear, the clear
              button once there is. */}
          {filter ? (
            <span className="absolute right-1.5 top-0 bottom-0 flex items-center">
              <CloseButton
                onClick={() => {
                  setFilter('');
                  filterRef.current?.focus();
                }}
              />
            </span>
          ) : !filterFocused && filterShortcut ? (
            <span className="absolute right-1.5 top-0 bottom-0 flex items-center pointer-events-none">
              <Kbd>{filterShortcut}</Kbd>
            </span>
          ) : null}
        </div>
        <button
          type="button"
          title={`${hideClosed ? 'Show' : 'Hide'} closed tasks${closedShortcut ? ` (${closedShortcut})` : ''}`}
          className={`shrink-0 p-1 rounded-sm transition-colors ${
            hideClosed ? 'text-accent-hover hover:text-primary' : 'text-muted hover:text-primary'
          }`}
          onClick={toggleClosed}
          tabIndex={-1}
        >
          <ClosedTasksIcon hidden={hideClosed} />
        </button>
      </div>
      <div ref={listRef} className="flex-1 overflow-y-auto">
        {sections.length === 0 ? (
          <div className="text-sm text-muted text-center py-4">
            {filtering ? 'No matching tasks' : 'Every task is closed'}
          </div>
        ) : null}
        {sections.map(({ bucket, count, rows }) => {
          const isCollapsed = !filtering && collapsed.includes(bucket);
          const headerClass =
            'flex w-full items-center gap-1 px-2 py-1 bg-surface-alt text-xs font-semibold text-secondary uppercase tracking-wider';
          return (
            <div key={bucket}>
              {filtering ? (
                // A click here would rewrite a fold preference the filtered list ignores.
                <div className={headerClass} data-flip-key={`group:${bucket}`}>
                  <span className="w-3 shrink-0" />
                  <span className="truncate">{bucket}</span>
                  <span className="ml-auto text-muted">{count}</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => toggle(bucket)}
                  className={`${headerClass} hover:bg-surface-hover hover:text-primary transition-colors`}
                  data-flip-key={`group:${bucket}`}
                >
                  <span className="w-3 shrink-0">{isCollapsed ? '▸' : '▾'}</span>
                  <span className="truncate">{bucket}</span>
                  <span className="ml-auto text-muted">{count}</span>
                </button>
              )}
              {rows.map(({ task, rootId, depth, foldable, pinIds }) => (
                <div key={task.id} data-flip-key={task.id} className={`relative ${INDENTS[Math.min(depth, 3)]}`}>
                  {foldable && (
                    <button
                      type="button"
                      aria-expanded={state.expandedTaskIds.has(task.id)}
                      aria-label={`${state.expandedTaskIds.has(task.id) ? 'Collapse' : 'Expand'} ${task.name}`}
                      className={`absolute top-2 z-10 h-3 w-2 text-[10px] leading-none text-muted hover:text-primary transition-colors ${ARROW_OFFSETS[Math.min(depth, 3)]}`}
                      onClick={() => dispatch({ type: 'TOGGLE_SUBTASKS', taskId: task.id })}
                    >
                      {state.expandedTaskIds.has(task.id) ? '▾' : '▸'}
                    </button>
                  )}
                  <TaskTab
                    task={task}
                    repoName={repoNameFor(task)}
                    isActive={task.id === state.activeTaskId}
                    search={filter}
                    isSelected={task.id === selectedId}
                    pr={prs[task.id]}
                    onClick={() => openTask(task.id)}
                    onClose={() => {
                      window.bifrost.stopTask(task.id).then((updated) => {
                        dispatch({ type: 'UPDATE_TASK', task: updated });
                        if (state.activeTaskId === task.id) {
                          dispatch({ type: 'SET_ACTIVE_TASK', taskId: nextActiveTaskId(state, task.id) });
                        }
                      });
                    }}
                    onRename={(name) => {
                      window.bifrost.renameTask(task.id, name).then((updated) => {
                        dispatch({ type: 'UPDATE_TASK', task: updated });
                      });
                    }}
                    isPinned={pinIds.length > 0}
                    onTogglePin={() => togglePin(rootId, pinIds)}
                    epicGroup={epicIds.has(rootId)}
                    onRegenerateTitle={async () => {
                      try {
                        const result = await window.bifrost.regenerateTaskTitle(task.id);
                        if (!result) {
                          const message =
                            config?.oneshotAgent === 'off'
                              ? 'Titles are off in Settings → Agent'
                              : 'No transcript to generate a title from';
                          dispatch({ type: 'SHOW_TOAST', message });
                          return;
                        }
                        dispatch({ type: 'UPDATE_TASK', task: result.task });
                        dispatch({
                          type: 'SHOW_TOAST',
                          message: result.renamedBranch
                            ? `Renamed to "${result.task.name}" on ${result.renamedBranch}`
                            : `Renamed to "${result.task.name}"`,
                        });
                      } catch {
                        dispatch({ type: 'SHOW_TOAST', message: 'Title generation failed' });
                      }
                    }}
                  />
                </div>
              ))}
            </div>
          );
        })}
      </div>
      {config?.radio?.channelsFile ? <RadioPlayer /> : null}
      <div
        onMouseDown={(e) => {
          e.preventDefault();
          const startX = e.clientX;
          const startWidth = width;
          const onMove = (ev: MouseEvent) => {
            setDragWidth(Math.min(480, Math.max(160, startWidth + ev.clientX - startX)));
          };
          const onUp = () => {
            window.removeEventListener('mousemove', onMove);
            window.removeEventListener('mouseup', onUp);
            setDragWidth((w) => {
              if (w != null && config) {
                const updated = { ...config, sidebarWidth: w };
                dispatch({ type: 'SET_CONFIG', config: updated });
                window.bifrost.saveConfig(updated);
              }
              return null;
            });
          };
          window.addEventListener('mousemove', onMove);
          window.addEventListener('mouseup', onUp);
        }}
        className="absolute top-0 right-0 bottom-0 w-1 cursor-col-resize hover:bg-accent/40 transition-colors"
      />
    </div>
  );
}

/** An eye, struck through while closed tasks are hidden. */
function ClosedTasksIcon({ hidden }: { hidden: boolean }) {
  return (
    <svg
      width={14}
      height={14}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M1.5 8s2.5-4.5 6.5-4.5S14.5 8 14.5 8s-2.5 4.5-6.5 4.5S1.5 8 1.5 8z" />
      <circle cx="8" cy="8" r="2" />
      {hidden ? <path d="M2.5 13.5l11-11" /> : null}
    </svg>
  );
}
