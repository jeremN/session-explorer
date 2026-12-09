// The readers by agent, and the choice of the agents from a flag or from the config.
import { z } from 'zod';

import { parseOrThrow } from '../core/zod.ts';
import { claudeReader } from './claude.ts';
import { codexReader } from './codex.ts';
import { grokReader } from './grok.ts';
import { opencodeReader } from './opencode.ts';
import { AGENTS } from './reader.ts';
import type { AgentName, Reader } from './reader.ts';

export const READERS: Record<AgentName, () => Reader> = { claude: () => claudeReader(), codex: () => codexReader(), opencode: () => opencodeReader(), grok: () => grokReader() };

// A list of agents: `claude,codex` from a flag, or an array from the config file. The result is in the order of AGENTS.
const LIST = `a list of agents, among ${AGENTS.join(', ')}`;
const agentsSchema = z.preprocess(
	(value) => (typeof value === 'string' ? value.split(',').map((name) => name.trim()) : value),
	z
		.array(z.unknown(), { error: LIST })
		.min(1, LIST)
		.superRefine((names, context) => {
			const unknown = names.find((name) => !(AGENTS as readonly unknown[]).includes(name));
			if (unknown !== undefined) context.addIssue({ code: 'custom', message: `unknown agent ${String(unknown)}. Known: ${AGENTS.join(', ')}` });
		})
		.transform((names) => AGENTS.filter((name) => names.includes(name)))
);

export function agentsOf(value: unknown, at: string): AgentName[] {
	return parseOrThrow(agentsSchema, value, at);
}

// The flag wins over the config. The default is each agent.
export const chosenAgents = (flag: string | undefined, config: unknown): AgentName[] => (flag !== undefined ? agentsOf(flag, '--agent') : config !== undefined ? agentsOf(config, 'agents') : [...AGENTS]);
