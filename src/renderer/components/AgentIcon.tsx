import type { AgentKind } from '../../shared/types';

export const AGENT_NAMES: Record<AgentKind, string> = {
  claude: 'Claude',
  codex: 'Codex',
  copilot: 'Copilot',
  agy: 'Antigravity',
};

/** One-colour glyphs that echo each product's mark, drawn small enough for a task row. */
const GLYPHS: Record<AgentKind, string> = {
  claude: 'M8 2v12M2 8h12M3.8 3.8l8.4 8.4M12.2 3.8l-8.4 8.4',
  copilot: 'M2 8a3 3 0 1 0 6 0a3 3 0 1 0-6 0M8 8a3 3 0 1 0 6 0a3 3 0 1 0-6 0',
  codex: 'M3 4.5L6.5 8L3 11.5M8.5 12H13',
  agy: 'M2.5 13C4 2.5 12 2.5 13.5 13M5.5 13C6.5 7.5 9.5 7.5 10.5 13',
};

/** Copilot's and Codex's marks are monochrome, so theirs stay muted. */
const COLOURS: Record<AgentKind, string> = {
  claude: 'text-agent-claude',
  codex: 'text-muted',
  copilot: 'text-muted',
  agy: 'text-agent-agy',
};

export default function AgentIcon({ agent, size = 10 }: { agent: AgentKind; size?: number }) {
  return (
    <svg
      className={COLOURS[agent]}
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.6"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d={GLYPHS[agent]} />
    </svg>
  );
}
