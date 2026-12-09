// Live search over the sessions, for the local server. It reads the transcripts at each request through the readers and
// keeps nothing: no index, no cache, no log of the query or of the hits. Caps on hits, sessions and time keep a request short.
import { isObject, text } from '../core/guards.ts';
import type { AgentName, Reader } from '../readers/reader.ts';

export type HitKind = 'prompt' | 'assistant' | 'tool';
export type SearchHit = { session: string; agent: AgentName; project: string; at?: string; kind: HitKind; snippet: string };
// `stopped`: the cap that ended the scan before the last session. Absent when every session of the window was read.
export type SearchResult = { hits: SearchHit[]; scanned: number; stopped?: 'results' | 'sessions' | 'time' };
export type SearchOptions = { limit?: number; maxSessions?: number; budgetMs?: number; perSession?: number; minLength?: number; sinceMs?: number; projects?: RegExp; now?: () => number };

const WIDTH = 160;

// The searchable texts of a session, in order: the user prompts, the text of the assistant, and each tool call as its
// name and its string arguments. A tool result is output, not something a person wrote or asked: it is not searched.
export function textsOf(rows: unknown[]): { kind: HitKind; text: string; at?: string }[] {
	const texts: { kind: HitKind; text: string; at?: string }[] = [];
	for (const row of rows) {
		if (!isObject(row) || !isObject(row.message)) continue;
		const at = text(row.timestamp) || undefined;
		const content = row.message.content;
		const blocks = typeof content === 'string' ? [{ type: 'text', text: content }] : Array.isArray(content) ? content : [];
		for (const block of blocks) {
			if (!isObject(block)) continue;
			if (block.type === 'text' && text(block.text)) texts.push({ kind: row.type === 'assistant' ? 'assistant' : 'prompt', text: text(block.text), at });
			else if (block.type === 'tool_use' && row.type === 'assistant') {
				const values = isObject(block.input) ? Object.values(block.input).filter((value): value is string => typeof value === 'string') : [];
				texts.push({ kind: 'tool', text: [text(block.name), ...values].join(' '), at });
			}
		}
	}
	return texts;
}

// About WIDTH characters around the hit, with the spaces folded. An ellipsis marks a cut side.
export function snippetOf(value: string, index: number, length: number): string {
	const start = Math.max(0, index - Math.floor((WIDTH - length) / 2));
	const end = Math.min(value.length, start + WIDTH);
	const from = Math.max(0, Math.min(start, end - WIDTH));
	return `${from > 0 ? '…' : ''}${value.slice(from, end).replace(/\s+/g, ' ').trim()}${end < value.length ? '…' : ''}`;
}

export function searchSessions(readers: Reader[], query: string, options: SearchOptions = {}): SearchResult {
	const { limit = 50, maxSessions = 2000, budgetMs = 5000, perSession = 3, sinceMs, projects = /(?:)/, now = Date.now } = options;
	const needle = query.toLowerCase();
	const hits: SearchHit[] = [];
	const started = now();
	let scanned = 0;
	for (const reader of readers) {
		for (const ref of reader.list({ projects, sinceMs })) {
			if (hits.length >= limit) return { hits, scanned, stopped: 'results' };
			if (scanned >= maxSessions) return { hits, scanned, stopped: 'sessions' };
			if (now() - started > budgetMs) return { hits, scanned, stopped: 'time' };
			scanned++;
			let rows: unknown[];
			try {
				rows = reader.read(ref).rows;
			} catch {
				// A file that the reader cannot read gives no hit. The build reports it; a search only skips it.
				continue;
			}
			let found = 0;
			for (const entry of textsOf(rows)) {
				const index = entry.text.toLowerCase().indexOf(needle);
				if (index < 0) continue;
				hits.push({ session: ref.id, agent: reader.agent, project: ref.project, ...(entry.at ? { at: entry.at } : {}), kind: entry.kind, snippet: snippetOf(entry.text, index, needle.length) });
				if (++found >= perSession || hits.length >= limit) break;
			}
		}
	}
	return hits.length >= limit ? { hits, scanned, stopped: 'results' } : { hits, scanned };
}

// The query and the caps of a request URL. Throws an Error whose message tells the person what to change.
export function searchParams(params: URLSearchParams): { query: string; limit: number; days: number } {
	const query = (params.get('q') ?? '').trim();
	if (query.length < 3) throw new Error('q : 3 caractères au moins');
	if (query.length > 200) throw new Error('q : 200 caractères au plus');
	const bounded = (name: string, fallback: number, max: number) => {
		const raw = params.get(name);
		if (raw === null) return fallback;
		const value = Number(raw);
		if (!Number.isInteger(value) || value < 1 || value > max) throw new Error(`${name} : entier de 1 à ${max}`);
		return value;
	};
	return { query, limit: bounded('limit', 50, 200), days: bounded('days', 30, 365) };
}
