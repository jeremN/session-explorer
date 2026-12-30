// Turns one index row and one session file into the shape the drawing code reads.
// Loaded by the page and by the Node tests.
const IDLE_GAP_SECONDS = 300;
const EDIT_TOOLS = ['Edit', 'Write', 'NotebookEdit', 'Bash'];
const HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' };

export const AGENT_NAMES = { claude: 'Claude Code', codex: 'Codex', opencode: 'opencode', grok: 'Grok' };
export const agentOf = (row) => row.agent ?? 'claude';

// `unpriced`: the number of requests with no known price behind the figure.
export const wasteText = (value, unpriced, money) => (!unpriced ? money(value) : value ? '≥ ' + money(value) : 'inconnu');
// `name`: 'requests' or 'commands'. A figure that the session does not say whole is a minimum, or unknown when it is 0.
export const known = (row, name, value, shown = String(value)) => (!row.unknown?.includes(name) ? shown : value ? '≥ ' + shown : 'inconnu');

// The cost of a session. `money` writes dollars. A computed cost of another agent is not what its subscription bills.
export function costText(row, money, { cost = row.cost, unpriced = row.unpricedRequests, requests = row.llmRequests } = {}) {
	const none = requests > 0 && unpriced === requests;
	if (!row.agent) return none ? 'n/a' : money(cost) + (unpriced ? ' + ' + unpriced + ' n/a' : '');
	if (none || requests === 0) return row.unknown?.includes('requests') || none ? 'inconnu' : money(cost);
	return known(row, 'requests', cost, money(cost)) + (unpriced ? ' + ' + unpriced + ' inconnu' : '') + (row.apiPrice ? ' au tarif API' : '');
}

// Trajectory expectations of a session (expect.ts): the names of the rules in the index, the rules that a session does
// not hold, and a short text of its verdicts.
export const ruleNames = (rows) => [...new Set(rows.flatMap((row) => Object.keys(row.expectations ?? {})))].sort();
export const failedRules = (row) => Object.entries(row.expectations ?? {}).filter(([, verdict]) => verdict.pass === false).map(([name]) => name);
export function rulesText(row) {
	const verdicts = Object.values(row.expectations ?? {});
	if (!verdicts.length) return undefined;
	const passed = verdicts.filter((verdict) => verdict.pass === true).length;
	const unknown = verdicts.filter((verdict) => verdict.pass === null).length;
	return passed + ' / ' + verdicts.length + (unknown ? ' (' + unknown + (unknown > 1 ? ' inconnues)' : ' inconnue)') : '');
}
export const esc = (value) => String(value).replace(/[&<>"]/g, (character) => HTML[character]);

// Greedy first fit over spans sorted by start. Returns the lane of each span.
export function packLanes(spans) {
	const ends = [];
	return spans.map(({ t0, t1 }) => {
		let lane = ends.findIndex((end) => end <= t0);
		if (lane === -1) lane = ends.length;
		ends[lane] = t1;
		return lane;
	});
}

const CALL_KINDS = new Set(['tool', 'edit', 'error', 'subagent']);

/**
 * One row per agent for the table of the session: the main agent first, then each subagent under the agent that
 * started it, by start time. A subagent with no known parent sits at depth 1 and keeps parent undefined. cost is
 * the sum of the priced requests, and unpriced counts the others. tokens leaves out the cache reads. activeSec goes
 * from the first event of the agent to its last one, on the active-time axis.
 */
function agentRowsOf(ev, subs) {
	const rowOf = (agent, name, description, parent, depth) => {
		const own = ev.filter((event) => event.agent === agent);
		const requests = own.filter((event) => event.kind === 'llm');
		const sum = (of) => requests.reduce((total, event) => total + of(event), 0);
		return {
			agent,
			name,
			description,
			parent,
			depth,
			first: own[0]?.i ?? -1,
			requests: requests.length,
			models: [...new Set(requests.map((event) => event.model).filter(Boolean))].sort(),
			cost: sum((event) => event.cost ?? 0),
			unpriced: requests.filter((event) => event.cost == null).length,
			tokens: sum((event) => (event.tok ? event.tok.fresh + event.tok.cw + event.tok.out : 0)),
			cacheRead: sum((event) => event.tok?.cr ?? 0),
			calls: own.filter((event) => CALL_KINDS.has(event.kind)).length,
			errors: own.filter((event) => event.kind === 'error').length,
			activeSec: own.length ? own.at(-1).t - own[0].t : 0
		};
	};
	const rows = [rowOf(0, '', '', undefined, 0)];
	const placed = new Set([0]);
	const byStart = subs.slice().sort((a, b) => a.t0 - b.t0);
	const place = (parent, depth) => {
		for (const sub of byStart) {
			if (placed.has(sub.agent) || (sub.parent ?? 0) !== parent) continue;
			placed.add(sub.agent);
			rows.push(rowOf(sub.agent, sub.name, sub.description, sub.parent, depth));
			place(sub.agent, depth + 1);
		}
	};
	place(0, 1);
	// Subagents that name each other as parent hang from no row: they go last, at depth 1.
	for (const sub of byStart) {
		if (placed.has(sub.agent)) continue;
		placed.add(sub.agent);
		rows.push(rowOf(sub.agent, sub.name, sub.description, sub.parent, 1));
		place(sub.agent, 2);
	}
	return rows;
}

export function adapt(row, data) {
	const ev = data.events.map((event, i) => ({
		...event,
		i,
		wall: event.t,
		t: event.ta,
		node: event.node ?? null,
		tool: event.tool ?? '',
		target: event.target ?? '',
		tok: event.tok && { ...event.tok, cw: event.tok.cw5m + event.tok.cw1h }
	}));
	const last = ev.at(-1);

	const llms = ev.filter((event) => event.kind === 'llm');
	let cum = 0;
	llms.forEach((event, index) => {
		cum += event.cost ?? 0;
		event.cum = cum;
		event.n = index + 1;
	});
	const tot = { cost: cum, fresh: 0, cw: 0, out: 0, cr: 0 };
	for (const event of llms) for (const key of ['fresh', 'cw', 'out', 'cr']) tot[key] += event.tok[key];

	const subs = data.agents.map((agent, index) => {
		const own = ev.filter((event) => event.agent === index + 1);
		return { name: agent.name, description: agent.description ?? '', agent: index + 1, t0: own[0]?.t ?? 0, t1: own.at(-1)?.t ?? 0, launch: agent.launch, parent: agent.parent, handoff: agent.handoff };
	});
	const byStart = subs.slice().sort((a, b) => a.t0 - b.t0);
	packLanes(byStart).forEach((lane, index) => {
		byStart[index].lane = lane;
	});
	const nLanes = subs.reduce((most, sub) => Math.max(most, sub.lane + 1), 0);

	const agentRows = agentRowsOf(ev, subs);
	// The second layout of the timeline: one lane per subagent, a parent above the subagents that it started.
	agentRows.slice(1).forEach((agent, lane) => {
		subs[agent.agent - 1].ownLane = lane;
	});
	// A lane label must tell two subagents of one name apart: nth is the rank by start time, 0 when the name is alone.
	for (const sub of subs) {
		const same = byStart.filter((other) => other.name === sub.name);
		sub.nth = same.length > 1 ? same.indexOf(sub) + 1 : 0;
	}

	const nodesOf = (event) => {
		const ids = [];
		if (event.node) ids.push(event.node);
		if (event.mark) ids.push(`know:${event.mark}`);
		if (event.agent > 0) ids.push(`sub:${subs[event.agent - 1].name}`);
		return ids;
	};
	const counts = {};
	const first = {};
	for (const event of ev) {
		for (const id of nodesOf(event)) {
			counts[id] = (counts[id] || 0) + 1;
			first[id] ??= event.i;
		}
	}

	const groups = new Map();
	for (const event of ev) {
		if (event.kind !== 'error') continue;
		const key = `${event.tool}\n${event.msg}`;
		const group = groups.get(key) ?? { msg: event.msg, tool: event.tool, n: 0, first: event.i, t0: event.t, t1: event.t };
		groups.set(key, group);
		group.n += 1;
		group.t1 = event.t;
	}
	const errors = [...groups.values()].sort((a, b) => b.n - a.n);

	const breaks = [];
	for (let index = 1; index < ev.length; index++) {
		const gap = (Date.parse(ev[index].wall) - Date.parse(ev[index - 1].wall)) / 1000;
		if (gap > IDLE_GAP_SECONDS) breaks.push((ev[index - 1].t + ev[index].t) / 2);
	}

	const firstAt = (iso) => ev.find((event) => event.wall >= iso) ?? last;
	const tasks = data.tasks.map((task, index) => {
		const iEdit = ev.find((event) => event.wall === task.editAt && EDIT_TOOLS.includes(event.tool))?.i;
		// "Plan, then go" is one task: the prompts before the first edit all belong to it.
		const asked = ev.filter((event) => event.kind === 'prompt' && event.wall >= task.start && event.wall <= task.editAt);
		return {
			...task,
			n: index + 1,
			t0: firstAt(task.start).t,
			t1: firstAt(task.end).t,
			i0: firstAt(task.start).i,
			iEdit,
			ask: asked[0]?.msg ?? '',
			prompts: asked.length,
			file: iEdit === undefined ? '' : ev[iEdit].target
		};
	});
	const taskOf = (event) => tasks.findLast((task) => event.wall >= task.start && event.wall <= task.end);

	const dur = last.t || 1;
	const worktree = row.project.includes('--') ? row.project.split('--').pop() : undefined;
	return {
		cfg: { title: data.title, date: row.start, durMin: dur / 60, tags: [row.agent && AGENT_NAMES[row.agent], row.origin && 'lancée par ' + row.origin, row.branch, worktree].filter(Boolean) },
		row,
		ev,
		llms,
		subs,
		agentRows,
		nLanes,
		counts,
		first,
		tot,
		errors,
		breaks,
		tasks,
		dur,
		unpriced: row.unpricedRequests,
		nodesOf,
		taskOf
	};
}

/**
 * The events cut into runs of one task each, in order: [{ task, from, to }], from and to as event indexes, to included.
 * task is undefined for a run outside every tracer task. The timeline list shows one group per run: the session has
 * no phase field, so the tasks of the tracer are the only cut that the data carries.
 */
export function taskRuns(ev, taskOf) {
	const runs = [];
	ev.forEach((event, index) => {
		const task = taskOf(event);
		const last = runs.at(-1);
		if (last && last.task === task) last.to = index;
		else runs.push({ task, from: index, to: index });
	});
	return runs;
}

/**
 * The milestones of the sequence ring: event indexes picked by a fixed rule, never by judgment. In priority order:
 * the last event, the prompts, the errors, the sub-agent launches, the first edit of each task. A candidate closer
 * than gap events to a picked one is skipped, so 27 prompts in a row give one milestone, not eight. At most max,
 * back in event order.
 */
export function ringMilestones(ev, tasks, max = 8, gap = Math.ceil(ev.length / 16)) {
	const last = ev.length - 1;
	if (last < 0) return [];
	const of = (kind) => ev.flatMap((event, index) => (event.kind === kind ? [index] : []));
	const order = [last, ...of('prompt'), ...of('error'), ...of('subagent'), ...tasks.flatMap((task) => (task.iEdit === undefined ? [] : [task.iEdit]))];
	const picked = [];
	for (const index of order) {
		if (picked.length >= max) break;
		if (picked.every((other) => Math.abs(other - index) >= gap)) picked.push(index);
	}
	return picked.sort((a, b) => a - b);
}

/**
 * The dots of the sequence ring: one per event up to slots, else one per bin of consecutive events. A bin takes the
 * kind that matters most among its events: an error first, then a sub-agent launch, a prompt, an edit.
 */
export function ringDots(ev, slots = 240) {
	const size = Math.max(1, Math.ceil(ev.length / slots));
	const rank = ['error', 'subagent', 'prompt', 'interrupt', 'edit'];
	const dots = [];
	for (let from = 0; from < ev.length; from += size) {
		const kinds = ev.slice(from, from + size).map((event) => event.kind);
		const kind = rank.find((name) => kinds.includes(name)) ?? kinds[0];
		dots.push({ from, to: Math.min(ev.length, from + size) - 1, kind });
	}
	return dots;
}
