// The contract of a session reader: one reader per agent. `read` gives rows in the Claude Code transcript format, so
// the parser, the tracer and the waste finder need no knowledge of the agent. Nothing here imports these tools.

export const AGENTS = ['claude', 'codex', 'opencode', 'grok'] as const;
export type AgentName = (typeof AGENTS)[number];
// `project`: the folder name of Claude Code, which `--projects` filters. `path`: the main file. `files`: the files
// of the subagents, or their ids in a database, for an agent that does not keep them next to the main file. `origin`: the program that started it.
export type SessionRef = { id: string; project: string; path: string; files?: string[]; origin?: string };
// `toolUseId`: the id of the tool call that started the subagent, when the agent records it. `parentId`: the agent id
// of the agent that started it, '' for the main agent, when the agent records it.
export type AgentMeta = { agentType?: string; description?: string; toolUseId?: string; parentId?: string };
// What a session does not say. `requests`: some requests, so the tokens and the cost are a minimum. `commands`: some
// commands, so the calls, the errors and the checks are a minimum.
export type Unknown = 'requests' | 'commands';
// A `message` can hold `reportedCostUsd`: the cost that the agent gives for the request.
// `subagents`: the meta of each subagent, by agent id. `problems`: the rows that the reader does not know.
export type SessionRows = { rows: unknown[]; subagents: Record<string, AgentMeta>; unknown?: Unknown[]; problems?: string[] };
export type Reader = {
	agent: AgentName;
	// One at a time, the sessions of the projects whose main file was written since `sinceMs`. None when the agent is
	// not installed. `onProblem` gets a message for each file that the reader cannot place.
	list(filter: { projects: RegExp; sinceMs?: number; onProblem?: (message: string) => void }): Iterable<SessionRef>;
	read(ref: SessionRef): SessionRows;
};
