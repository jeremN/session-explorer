// The contract of a session reader: one reader per agent. `read` gives rows in the Claude Code transcript format, so
// the parser, the tracer and the waste finder need no knowledge of the agent. Nothing here imports these tools.

// `project`: the folder name of Claude Code, which `--projects` filters. `path`: the main file.
export type SessionRef = { id: string; project: string; path: string };
export type AgentMeta = { agentType?: string; description?: string };
// `subagents`: the meta of each subagent, by agent id.
export type SessionRows = { rows: unknown[]; subagents: Record<string, AgentMeta> };
export type Reader = {
	// One at a time, the sessions of the projects whose main file was written since `sinceMs`. None when the agent is not installed.
	list(filter: { projects: RegExp; sinceMs?: number }): Iterable<SessionRef>;
	read(ref: SessionRef): SessionRows;
};
