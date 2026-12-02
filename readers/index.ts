// The readers by agent, and the choice of the agents from a flag or from the config.
import { claudeReader } from './claude.ts';
import { codexReader } from './codex.ts';
import { grokReader } from './grok.ts';
import { opencodeReader } from './opencode.ts';
import { AGENTS } from './reader.ts';
import type { AgentName, Reader } from './reader.ts';

export const READERS: Record<AgentName, () => Reader> = { claude: () => claudeReader(), codex: () => codexReader(), opencode: () => opencodeReader(), grok: () => grokReader() };

export function agentsOf(value: unknown, at: string): AgentName[] {
	const names = typeof value === 'string' ? value.split(',').map((name) => name.trim()) : value;
	if (!Array.isArray(names) || names.length === 0) throw new Error(`${at}: a list of agents, among ${AGENTS.join(', ')}`);
	for (const name of names) if (!AGENTS.includes(name)) throw new Error(`${at}: unknown agent ${name}. Known: ${AGENTS.join(', ')}`);
	return AGENTS.filter((name) => names.includes(name));
}

// The flag wins over the config. The default is each agent.
export const chosenAgents = (flag: string | undefined, config: unknown): AgentName[] => (flag !== undefined ? agentsOf(flag, '--agent') : config !== undefined ? agentsOf(config, 'agents') : [...AGENTS]);
