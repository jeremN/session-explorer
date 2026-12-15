// Render functions of the "Évaluations" view. Pure: they return HTML strings, so Node tests cover them.
// Every string that comes from a spec or a run goes through esc().
import { esc } from './adapt.mjs';
import { renderTask } from './launch.mjs';
import { help, pill, stat } from './ui.mjs';
import { verdictOf } from './verdict.mjs';

// [key, label, format, better]. better: 'low', 'high' or null (no best mark).
const kfmt = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1000 ? (n / 1000).toFixed(n >= 1e5 ? 0 : 1) + 'k' : String(Math.round(n)));
const dec = (n) => String(Math.round(n * 100) / 100);
// A cheap model costs less than a cent per run: show four decimals there.
const money = (n) => (n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2));
const ROWS = [
	['cost', 'Coût ($)', money, 'low'],
	['billedTokens', 'Tokens facturés', kfmt, 'low'],
	['wallSec', 'Durée (s)', (n) => String(Math.round(n)), 'low'],
	['errors', 'Erreurs', dec, 'low'],
	['denials', 'Refus système', dec, 'low'],
	['outages', 'Pannes du classifieur', dec, null],
	['loops', 'Boucles', dec, 'low'],
	['retries', 'Relances', dec, 'low'],
	['subagentCost', 'Coût sous-agents', (n) => n.toFixed(2), 'low'],
	['skillLoads', 'Skills chargés', dec, null],
	['verified', 'Tâches vérifiées', dec, 'high'],
	['failed', 'Vérifs en échec', dec, 'low'],
	// The behavior metrics (session-explorer/behavior.ts). An eval of an older runner has none, so the rows stay hidden.
	['toolCalls', 'Appels d’outils', dec, 'low'],
	['explore', 'Explorations', dec, null],
	['edits', 'Éditions', dec, null],
	['testRuns', 'Tests lancés', dec, null],
	['testFailures', 'Tests en échec', dec, 'low'],
	['redGreenCycles', 'Cycles rouge-vert', dec, null],
	['typeChecks', 'Vérifs de types', dec, null],
	['lintRuns', 'Lints lancés', dec, null],
	['rereads', 'Relectures', dec, 'low'],
	['reruns', 'Vérifs répétées', dec, 'low'],
	['toolErrors', 'Erreurs d’outils', dec, 'low'],
	['firstContextTokens', 'Contexte initial', kfmt, 'low'],
	['lines', 'Lignes modifiées', (n) => String(Math.round(n)), null],
	['cacheReadShare', 'Lecture cache', (n) => Math.round(n * 100) + ' %', 'high']
];
const STATUS = {
	ok: ['ok', 'positive'],
	timeout: ['délai dépassé', 'warning'],
	budget: ['budget', 'warning'],
	error: ['erreur', 'negative'],
	skipped: ['ignoré', 'neutral'],
	interrupted: ['interrompu', 'warning']
};
// The classes of a step, in the order of the legend. A class outside this list is drawn as other.
const STEPS = {
	explore: 'exploration',
	edit: 'édition',
	test: 'test',
	'test-failed': 'test en échec',
	types: 'types',
	lint: 'lint',
	build: 'build',
	install: 'installation',
	git: 'git',
	other: 'autre'
};
const stepClass = (name) => (Object.hasOwn(STEPS, name) ? name : 'other');
const percent = (n) => Math.round(n * 100) + ' %';
const format = (key) => (key === 'testShare' ? percent : ROWS.find(([name]) => name === key)[2]);

/** Pass-rate pill: "k/n". positive when every run passed, negative when none did, warning between. */
export function passPill({ passed, n }) {
	const tone = n === 0 ? 'neutral' : passed === n ? 'positive' : passed === 0 ? 'negative' : 'warning';
	return pill(passed + '/' + n, tone);
}

// One dot per run on a strip. Every cell of a row shares one scale, so the dots compare across configurations.
function dots(values, { min, max }) {
	const width = 88;
	const x = (value) => (max === min ? width / 2 : 4 + ((value - min) / (max - min)) * (width - 8));
	return (
		'<svg class="ev-dots" width="' + width + '" height="12" viewBox="0 0 ' + width + ' 12" aria-hidden="true">' +
		'<line x1="0" y1="6" x2="' + width + '" y2="6" stroke="var(--grid)"/>' +
		values.map((value) => '<circle cx="' + x(value).toFixed(1) + '" cy="6" r="2.5" fill="var(--s1)" fill-opacity=".8"/>').join('') +
		'</svg>'
	);
}

/** A metric cell: the median in mono, "min–max" in muted, one dot per counted run. */
export function metricCell(spread, key, scale, best = false) {
	const show = format(key);
	return (
		'<td' + (best ? ' data-best' : '') + '>' +
		'<span class="ev-med">' + esc(show(spread.median)) + '</span> ' +
		'<span class="ev-range">' + esc(show(spread.min) + '–' + show(spread.max)) + '</span>' +
		dots(spread.values, scale) +
		'</td>'
	);
}

function bestConfigs(configs, key, better) {
	const medians = configs.map((config) => config.metrics[key]?.median);
	const present = medians.filter((value) => value !== undefined);
	if (!better || present.length < 2 || present.every((value) => value === present[0])) return new Set();
	const target = better === 'low' ? Math.min(...present) : Math.max(...present);
	return new Set(medians.flatMap((value, index) => (value === target ? [index] : [])));
}

/** The "Comparaison" panel: one row per metric, one column per configuration. */
export function renderComparison(ev) {
	const head = '<tr><th scope="col">Métrique</th>' + ev.configs.map((config) => '<th scope="col">' + esc(config.name) + (config.agent && config.agent !== 'claude' ? ' <small>' + esc(config.agent) + '</small>' : '') + '</th>').join('') + '</tr>';
	const pass = '<tr><th scope="row">Réussite</th>' + ev.configs.map((config) => '<td>' + passPill(config.pass) + '</td>').join('') + '</tr>';
	// The share of tests tells a near miss (27/28) from a run that did nothing (0/28): the pass rate does not.
	const shares = testShares(ev);
	const present = shares.filter(Boolean);
	let tests = '';
	if (present.length) {
		const all = present.flatMap((spread) => spread.values);
		const scale = { min: Math.min(...all), max: Math.max(...all) };
		const medians = present.map((spread) => spread.median);
		const top = Math.max(...medians);
		const marked = present.length > 1 && !medians.every((value) => value === top);
		tests = '<tr><th scope="row">Tests passés</th>' + shares.map((spread) => (spread ? metricCell(spread, 'testShare', scale, marked && spread.median === top) : '<td>—</td>')).join('') + '</tr>';
	}
	// One row per grader: the runs with findings out of the graded runs. Fewer is better, so the tone of passPill is reversed.
	// A grade that cannot judge is out of the graded runs: the cell counts it apart.
	const graders = [...new Set(ev.configs.flatMap((config) => Object.keys(config.grades ?? {})))];
	const graded = graders.map((name) => {
		const cells = ev.configs.map((config) => {
			const stats = config.grades?.[name];
			if (!stats) return '<td>—</td>';
			const tone = stats.graded === 0 ? 'neutral' : stats.withFindings === 0 ? 'positive' : stats.withFindings === stats.graded ? 'negative' : 'warning';
			const unknown = stats.unknown ? ' <span class="ev-range">' + stats.unknown + ' inconnu' + (stats.unknown > 1 ? 's' : '') + '</span>' : '';
			return '<td>' + pill(stats.withFindings + '/' + stats.graded, tone) + ' <span class="ev-range">' + stats.findings + ' constat' + (stats.findings === 1 ? '' : 's') + '</span>' + unknown + '</td>';
		});
		return '<tr><th scope="row">Constats ' + esc(name) + '</th>' + cells.join('') + '</tr>';
	});
	// One row per trajectory expectation: the runs that pass the rule, out of the runs with a verdict.
	const rules = [...new Set(ev.configs.flatMap((config) => Object.keys(config.expectations ?? {})))];
	const expected = rules.map((name) => {
		const cells = ev.configs.map((config) => {
			const stats = config.expectations?.[name];
			if (!stats) return '<td>—</td>';
			const unknown = stats.unknown ? ' <span class="ev-range">' + stats.unknown + ' inconnu' + (stats.unknown > 1 ? 's' : '') + '</span>' : '';
			return '<td>' + passPill(stats) + unknown + '</td>';
		});
		return '<tr><th scope="row">Règle ' + esc(name) + '</th>' + cells.join('') + '</tr>';
	});
	const rows = ROWS.flatMap(([key, label, , better]) => {
		const all = ev.configs.flatMap((config) => config.metrics[key]?.values ?? []);
		// A row where every run has 0 says nothing. Print and refusal counters stay at 0 in print mode.
		if (all.length === 0 || all.every((value) => value === 0)) return [];
		const scale = { min: Math.min(...all), max: Math.max(...all) };
		const best = bestConfigs(ev.configs, key, better);
		const cells = ev.configs.map((config, index) => (config.metrics[key] ? metricCell(config.metrics[key], key, scale, best.has(index)) : '<td>—</td>'));
		return ['<tr><th scope="row">' + esc(label) + '</th>' + cells.join('') + '</tr>'];
	});
	// A run lints only at the end when every lint comes after its last edit: k runs out of the runs that lint.
	const lintEnd = ev.configs.some((config) => config.metrics.lintOnlyAtEnd)
		? '<tr><th scope="row">Lint seulement à la fin</th>' +
			ev.configs
				.map((config) => {
					const values = config.metrics.lintOnlyAtEnd?.values;
					return values ? '<td>' + pill(values.filter((value) => value === 1).length + '/' + values.length, 'neutral') + ' <span class="ev-range">runs avec lint</span></td>' : '<td>—</td>';
				})
				.join('') +
			'</tr>'
		: '';
	// A run ends red after a green when a test passed, then its last test failed: k runs out of the runs that test.
	const redEnd = ev.configs.some((config) => config.metrics.redAfterGreen)
		? '<tr><th scope="row">Finit rouge après un vert</th>' +
			ev.configs
				.map((config) => {
					const values = config.metrics.redAfterGreen?.values;
					return values ? '<td>' + pill(values.filter((value) => value === 1).length + '/' + values.length, 'neutral') + ' <span class="ev-range">runs avec tests</span></td>' : '<td>—</td>';
				})
				.join('') +
			'</tr>'
		: '';
	return '<table class="ev-table ev-compare"><thead>' + head + '</thead><tbody>' + pass + tests + graded.join('') + expected.join('') + rows.join('') + lintEnd + redEnd + '</tbody></table>';
}

// The check of one run: the verdict, the share of its tests, and a mark when the check ran again on the saved diff.
// An infra failure (the database did not start, for example) says nothing about the agent: it is not an "échec".
function checkCell(run) {
	const check = run.acceptance;
	const verdict = check.infra ? pill('infra', 'warning') : check.passed ? pill('passe', 'positive') : pill('échec', 'negative');
	const tests = check.tests ? ' <span class="ev-range">' + check.tests.passed + '/' + check.tests.total + '</span>' : '';
	const before = run.rechecked?.previous;
	const title = before ? 'avant : ' + (before.passed ? 'passe' : 'échec') + (before.tests ? ' ' + before.tests.passed + '/' + before.tests.total : '') : '';
	const recheck = run.rechecked ? ' <small class="ev-range"' + (title ? ' title="' + esc(title) + '"' : '') + '>revérifié</small>' : '';
	const note = check.note ? ' <small class="ev-range" title="' + esc(check.note) + '">note</small>' : '';
	return verdict + tests + recheck + note;
}

// Why the check of a run failed: the names of its failing tests, and the end of its log. `base` is the folder of the eval.
// A run from the cache has its log in another eval.
function failure(run, base) {
	const check = run.acceptance;
	if (check.passed) return '';
	const names = check.failed ?? [];
	const log = base === undefined || run.cached ? '' : 'evals/' + evalPath(base) + '/runs/' + encodeURIComponent(run.id) + '/acceptance.log';
	if (!names.length && !log) return '';
	// One disclosure for the failing tests and the log: the row stays on one line until the person opens it.
	const summary = [names.length ? names.length + (names.length > 1 ? ' tests' : ' test') + ' en échec' : '', log ? 'journal' : ''].filter(Boolean).join(' · ');
	const list = names.length ? '<ul class="la-list">' + names.map((name) => '<li>' + esc(name) + '</li>').join('') + '</ul>' : '';
	const pre = log ? '<pre class="la-pre">Chargement…</pre>' : '';
	return '<details class="ev-why"' + (log ? ' data-log="' + esc(log) + '"' : '') + '><summary>' + summary + '</summary>' + list + pre + '</details>';
}

/** The share of the tests that passed, per configuration, from the runs that report a test count. */
export function testShares(ev) {
	return ev.configs.map((config) => {
		const values = ev.runs.filter((run) => run.config === config.name && run.acceptance?.tests?.total > 0 && !run.acceptance.infra).map((run) => run.acceptance.tests.passed / run.acceptance.tests.total);
		if (!values.length) return undefined;
		const sorted = [...values].sort((a, b) => a - b);
		return { n: values.length, median: sorted[(sorted.length - 1) >> 1], min: sorted[0], max: sorted.at(-1), values };
	});
}

// The expectations that a run fails, each with its reason. None: nothing.
function brokenRules(run) {
	const failed = Object.entries(run.expectations ?? {}).filter(([, verdict]) => verdict.pass === false);
	if (!failed.length) return '';
	return '<details class="ev-why"><summary>' + failed.length + (failed.length > 1 ? ' règles non tenues' : ' règle non tenue') + '</summary><ul class="la-list">' + failed.map(([name, verdict]) => '<li>' + esc(name) + ' : ' + esc(verdict.reason) + '</li>').join('') + '</ul></details>';
}

// One cell per tool call of the run, coloured by its first class.
function band(steps) {
	const cells = steps.map((name) => '<i data-step="' + stepClass(name) + '" title="' + STEPS[stepClass(name)] + '"></i>').join('');
	return '<span class="ev-band" role="img" aria-label="' + steps.length + ' étapes">' + cells + '</span>';
}

function legend(classes) {
	const items = Object.keys(STEPS)
		.filter((name) => classes.has(name))
		.map((name) => '<span><i data-step="' + name + '"></i>' + STEPS[name] + '</span>');
	return '<p class="ev-legend">' + items.join('') + '</p>';
}

// An arrow out of a box: the link opens the session of the run.
const OPEN_ICON = '<svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M9 3h4v4M13 3 7.5 8.5M11 9.5V13H3V5h3.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>';

/** The "Runs" panel: one row per planned run, and the legend of the step bands. `base`: the folder of the eval under `evals/`. */
export function renderRuns(ev, base) {
	const head = '<tr><th scope="col">Run</th><th scope="col">Config</th><th scope="col">Statut</th><th scope="col">Vérif</th><th scope="col">Coût</th><th scope="col">Durée</th><th scope="col">Diff</th><th scope="col">Étapes</th><th scope="col"></th></tr>';
	const seen = new Set(ev.runs.flatMap((run) => (Array.isArray(run.steps) ? run.steps.map(stepClass) : [])));
	const rows = ev.runs.map((run) => {
		const [label, tone] = STATUS[run.status] ?? [run.status, 'neutral'];
		const check = run.acceptance ? '<div class="ev-check">' + checkCell(run) + failure(run, base) + '</div>' : '—';
		// A codex run with no price in its config has no cost.
		const cost = typeof run.metrics?.cost === 'number' ? money(run.metrics.cost) + ' $' : '—';
		const wall = run.wallSec === undefined ? '—' : Math.round(run.wallSec) + ' s';
		const diff = run.diff ? '+' + run.diff.added + '−' + run.diff.deleted : '—';
		const link = run.sessionId && run.status !== 'skipped' ? '<a class="ev-open" href="#' + esc(run.sessionId) + '" aria-label="Ouvrir la session du run ' + esc(run.id) + '" title="Ouvrir la session">' + OPEN_ICON + '</a>' : '';
		const hosts = run.blockedHosts?.length ? ' <small class="ev-range" title="' + esc(run.blockedHosts.join(', ')) + '">' + run.blockedHosts.length + ' hôte' + (run.blockedHosts.length > 1 ? 's' : '') + ' bloqué' + (run.blockedHosts.length > 1 ? 's' : '') + '</small>' : '';
		const steps = (Array.isArray(run.steps) && run.steps.length ? band(run.steps) : '—') + brokenRules(run);
		return '<tr><td>' + esc(run.id) + '</td><td>' + esc(run.config) + '</td><td>' + pill(label, tone) + hosts + '</td><td>' + check + '</td><td>' + cost + '</td><td>' + wall + '</td><td>' + diff + '</td><td>' + steps + '</td><td>' + link + '</td></tr>';
	});
	return '<table class="ev-table ev-runs"><thead>' + head + '</thead><tbody>' + rows.join('') + '</tbody></table>' + (seen.size ? legend(seen) : '');
}

/** The options of the eval picker. */
export function renderEvalOptions(evals, selectedId) {
	return evals
		.map((item) => {
			const day = new Date(item.generatedAt).toLocaleDateString('fr-FR');
			return '<option value="' + esc(item.id) + '"' + (item.id === selectedId ? ' selected' : '') + '>' + esc(item.name) + ' · ' + esc(day) + '</option>';
		})
		.join('');
}

/** The path of the edits.patch of each config with edits, by config name. The view reads them before it renders. */
export function editsPaths(ev) {
	return Object.fromEntries(ev.configs.filter((config) => typeof config.editsPatch === 'string').map((config) => [config.name, config.editsPatch]));
}

const patchLine = (line) => (line.startsWith('+') && !line.startsWith('+++') ? '<ins>' + esc(line) + '</ins>' : line.startsWith('-') && !line.startsWith('---') ? '<del>' + esc(line) + '</del>' : esc(line));
/** The lines of a patch as HTML: the added lines in <ins>, the deleted lines in <del>. */
export const renderPatch = (text) => String(text).split('\n').map(patchLine).join('\n');

/** The "Variantes" panel: for each config with edits, the diff of its edited files against the base. */
export function renderEdits(ev, patches = {}) {
	const blocks = Object.entries(editsPaths(ev)).map(([name, path]) => {
		const text = patches[name];
		const body = typeof text === 'string' ? renderPatch(text) : 'diff illisible : ' + esc(path);
		return '<details class="ev-edits"><summary>' + esc(name) + ' · ' + esc(path) + '</summary><pre class="ev-patch">' + body + '</pre></details>';
	});
	return blocks.length ? '<section class="panel"><h3>Variantes</h3>' + blocks.join('') + '</section>' : '';
}

// The terms of a table, each with its definition.
const termLine = (terms) => '<p class="ev-legend ev-terms">' + terms.map(([label, key]) => '<span>' + label + help(key) + '</span>').join('') + '</p>';

// One entry per name, the first one that has a description wins.
function described(entries) {
	const found = new Map();
	for (const { name, description } of entries) if (!found.get(name)) found.set(name, description);
	return [...found];
}
const definitions = (title, entries, extra = () => '') => (entries.length ? '<h4>' + title + '</h4><dl class="ev-defs">' + entries.map(([name, text]) => '<dt>' + esc(name) + '</dt><dd>' + (text ? esc(text) : '<i>pas de description</i>') + extra(name) + '</dd>').join('') + '</dl>' : '');

/** The "Ce qui est évalué" panel, from the saved evals: each task and its check, what each config changes, what each
 * grader reads. `evals`: [{ ev, base }], `base` is the folder of the eval. `configs`: the names to show, else all. */
export function renderEvaluated(evals, configs) {
	// An eval of an older runner has no prompt in its spec.
	const known = evals.filter(({ ev }) => ev?.spec?.task?.prompt);
	if (!known.length) return '';
	const tasks = known.map(({ ev: { spec } }) => renderTask({ name: spec.name ?? '', summary: spec.task.summary ?? 'pas de description', prompt: spec.task.prompt, hiddenTests: spec.task.hiddenTests?.paths ?? [], acceptance: spec.task.acceptance?.command ?? '' }));
	const shown = known.flatMap(({ ev }) => ev.spec.configs ?? []).filter(({ name }) => !configs || configs.includes(name));
	const patches = (name) =>
		known
			.flatMap(({ ev, base }) => (base === undefined ? [] : (ev.configs ?? []).filter((config) => config.name === name && typeof config.editsPatch === 'string').map((config) => ' <a href="' + esc('evals/' + evalPath(base) + '/' + evalPath(config.editsPatch)) + '">→ modifications' + (known.length > 1 ? ' (' + esc(ev.spec.name) + ')' : '') + '</a>')))
			.join('');
	return '<section class="panel"><h3>Ce qui est évalué</h3>' + tasks.join('') + definitions('Configs', described(shown), patches) + definitions('Correcteurs', described(known.flatMap(({ ev }) => ev.spec.graders ?? []))) + '</section>';
}

/** The text that keys a finding. core/labels.ts hashes the same text: a label of a finding that changed is stale. */
export function findingText(finding) {
	return JSON.stringify([finding.file ?? '', finding.line ?? 0, finding.sample ?? 0, finding.summary]);
}

const RUN_VERDICTS = [
	['defect', 'défaut réel'],
	['no-defect', 'pas de défaut']
];
const FINDING_VERDICTS = [
	['real', 'réel'],
	['false', 'faux']
];

// Two buttons and a note for one label. The page sends the data-label fields to POST /api/labels. A second click on the
// pressed button deletes the label.
function labelButtons(target, verdicts, current) {
	const data = esc(JSON.stringify(target));
	const buttons = verdicts.map(([verdict, text]) => '<button type="button" class="ev-lb" data-label="' + data + '" data-verdict="' + verdict + '" aria-pressed="' + (current?.verdict === verdict) + '">' + text + '</button>').join('');
	const note = '<input class="ev-note" type="text" maxlength="200" placeholder="note" aria-label="note" value="' + esc(current?.note ?? '') + '">';
	return '<span class="ev-labels">' + buttons + note + '</span>';
}

// The output of one grader on one run: its verdict and its findings, with a label pair on each finding.
function graderOutput(run, grader, grade, mine) {
	const verdict = grade.status !== 'ok' ? pill(grade.status, 'warning') : grade.unknown ? pill('inconnu', 'warning') : (grade.flagged ?? grade.findings.length > 0) ? pill('signalé', 'negative') : pill('rien', 'positive');
	const gradeId = grade.id ?? '';
	const findings = grade.findings.map((finding, index) => {
		const place = finding.file ? ' <code>' + esc(finding.file) + (finding.line ? ':' + finding.line : '') + '</code>' : '';
		const sample = finding.sample === undefined ? '' : ' <small class="ev-range">passage ' + (finding.sample + 1) + '</small>';
		const current = mine.find((label) => label.grader === grader && label.level === 'finding' && label.finding === index);
		return '<li><b>' + esc(finding.severity) + '</b>' + place + sample + ' ' + esc(finding.summary) + ' ' + labelButtons({ run: run.id, grader, gradeId, level: 'finding', finding: index }, FINDING_VERDICTS, current) + '</li>';
	});
	const list = findings.length ? '<details class="ev-why"><summary>' + findings.length + (findings.length > 1 ? ' constats' : ' constat') + '</summary><ul class="la-list">' + findings.join('') + '</ul></details>' : '';
	return '<div class="ev-grader"><code>' + esc(grader) + '</code> ' + verdict + list + '</div>';
}

const STRATA = { disagreement: 'désaccord des correcteurs', random: 'tirage' };

/** The "Correcteurs" panel: one row per graded run. The person says if the diff of the run has a real defect: one label
 * for each grader of the run. Then each finding gets its own label.
 * `labels`: the labels of labels.json. A label of an older grade shows no pressed button.
 * `options.blind` (default true): the verdicts and the findings of the graders stay hidden until the run has a label, so
 * they do not steer the person. `options.queue`: the entries of label-queue.json for this eval, with `index` and
 * `total`: the panel then shows only these runs, in the queue order. The stratum shows after the run label only: before,
 * it would tell that the graders disagree. `options.status`: a line of HTML on the queue (renderQueueStatus). */
/** The count of labelled runs, as a whole sentence. */
export const labelledRuns = (count) => (count === 0 ? 'Aucun run étiqueté.' : count === 1 ? '1 run étiqueté.' : count + ' runs étiquetés.');

// The diff.patch of a run under `evals/`. A cached run reads the diff of the run it reuses, in a sibling eval folder.
function diffPath(run, base) {
	if (base === undefined) return undefined;
	if (!run.cached) return 'evals/' + evalPath(base) + '/runs/' + encodeURIComponent(run.id) + '/diff.patch';
	const parent = String(base).split('/').slice(0, -1);
	return 'evals/' + evalPath([...parent, run.cached.evalId].join('/')) + '/runs/' + encodeURIComponent(run.cached.id) + '/diff.patch';
}

// The diff of the run under its label row. The page loads the patch when the person opens it (data-diff).
function diffRow(run, base) {
	const path = diffPath(run, base);
	if (!path) return '';
	const size = run.diff ? ' <span class="ev-range">+' + run.diff.added + ' −' + run.diff.deleted + '</span>' : '';
	const raw = ' <a href="' + esc(path) + '" target="_blank" rel="noopener">ouvrir le patch <span aria-hidden="true">↗</span></a>';
	return '<tr class="ev-diff-row"><td colspan="4"><details class="ev-diff" data-diff="' + esc(path) + '"><summary>Diff du run ' + esc(run.id) + size + '</summary><pre class="ev-patch">Chargement du diff…</pre></details>' + raw + '</td></tr>';
}

export function renderGraders(ev, labels = [], { blind = true, queue, status = '', base } = {}) {
	const graded = ev.runs.filter((run) => Object.keys(run.grades ?? {}).length);
	const byId = new Map(graded.map((run) => [run.id, run]));
	const shown = queue ? queue.flatMap((entry) => (byId.has(entry.run) ? [{ run: byId.get(entry.run), entry }] : [])) : graded.map((run) => ({ run, entry: undefined }));
	const rows = shown.map(({ run, entry }) => {
		const grades = Object.entries(run.grades);
		const mine = labels.filter((label) => label.run === run.id && grades.some(([grader, grade]) => grader === label.grader && (grade.id ?? '') === label.gradeId));
		const runLabels = mine.filter((label) => label.level === 'run');
		const verdicts = new Set(runLabels.map((label) => label.verdict));
		const current = verdicts.size === 1 ? { verdict: [...verdicts][0], note: runLabels.find((label) => label.note)?.note } : undefined;
		const labelled = runLabels.length > 0;
		const open = labelled || !blind;
		const place = entry ? '<br><small class="ev-range">' + (entry.index + 1) + '/' + entry.total + '</small> <small class="ev-stratum"' + (labelled ? '' : ' hidden') + '>' + esc(STRATA[entry.stratum] ?? entry.stratum) + '</small>' : '';
		const target = { run: run.id, level: 'run', graders: grades.map(([grader, grade]) => ({ grader, gradeId: grade.id ?? '' })) };
		const output = '<span class="ev-masked"' + (open ? ' hidden' : '') + '>masqué jusqu’à votre avis</span><div class="ev-reveal"' + (open ? '' : ' hidden') + '>' + grades.map(([grader, grade]) => graderOutput(run, grader, grade, mine)).join('') + '</div>';
		return '<tr id="lq-' + esc(run.id) + '"><td>' + esc(run.id) + place + '</td><td>' + esc(run.config ?? '') + '</td><td>' + labelButtons(target, RUN_VERDICTS, current) + '</td><td>' + output + '</td></tr>' + diffRow(run, base);
	});
	if (!rows.length) return '';
	const head = '<tr><th scope="col">Run</th><th scope="col">Config</th><th scope="col">Votre avis</th><th scope="col">Correcteurs</th></tr>';
	const done = new Set(labels.filter((label) => label.level === 'run').map((label) => label.run)).size;
	const toggle = '<label class="ev-blind-toggle"><input type="checkbox" class="ev-blind"' + (blind ? '' : ' checked') + '> montrer les correcteurs avant mon avis</label>';
	return '<section class="panel"><h3>Correcteurs</h3><p class="ev-legend">Dites si le diff de chaque run a un vrai défaut, puis si chaque constat est réel. <span class="ev-done">' + labelledRuns(done) + '</span> Accord : <code>pnpm eval:agreement</code> sur le dossier de l’évaluation ou de la campagne. ' + toggle + '</p>' + status + '<p class="ev-label-status" role="status"></p><div class="ev-scroll"><table class="ev-table">' + head + rows.join('') + '</table></div></section>';
}

/** The line on the work queue of label-queue.json. `queue`: its entries. `labelled`: the keys `eval + "\u0000" + run` of the
 * runs with a run label. `folder`: the path of the queue folder under `evals/`. The link goes to the next run to label. */
export function renderQueueStatus(queue, labelled, folder) {
	const done = queue.filter((entry) => labelled.has(entry.eval + '\u0000' + entry.run)).length;
	const next = queue.find((entry) => !labelled.has(entry.eval + '\u0000' + entry.run));
	const line = 'File d’étiquetage : ' + done + '/' + queue.length + ' runs étiquetés. ';
	if (!next) return '<p class="ev-queue">' + line + 'File terminée : lancez <code>pnpm eval:agreement</code> sur <code>' + esc(folder) + '</code>.</p>';
	const hash = '#evals/' + evalPath(next.eval ? folder + '/' + next.eval : folder);
	return '<p class="ev-queue">' + line + '<a class="btn ev-next" href="' + esc(hash) + '" data-next-run="' + esc(next.run) + '">Run suivant : ' + esc(next.run) + (next.eval ? ' (' + esc(next.eval) + ')' : '') + ' <span aria-hidden="true">→</span></a></p>';
}

// The metrics of the "Distribution" panel: the label, the value of one run, the format of a value.
const SPREAD = [
	['Coût', (run) => run.metrics?.cost, (n) => money(n) + ' $'],
	['Durée', (run) => (typeof run.wallSec === 'number' ? run.wallSec / 60 : undefined), (n) => (n < 10 ? String(Math.round(n * 10) / 10) : String(Math.round(n))) + ' min'],
	['Appels d’outils', (run) => run.metrics?.toolCalls, (n) => String(Math.round(n))],
	['Lignes changées', (run) => (run.diff ? run.diff.added + run.diff.deleted : undefined), (n) => String(Math.round(n))]
];

// The end of an axis from 0: the first round value at or above `max` (1, 2, 2.5 or 5 times a power of 10).
export function niceMax(max) {
	if (!(max > 0)) return 1;
	const power = 10 ** Math.floor(Math.log10(max));
	return [1, 2, 2.5, 5, 10].map((step) => step * power).find((end) => end >= max);
}

const median = (values) => {
	const sorted = [...values].sort((a, b) => a - b);
	const middle = sorted.length >> 1;
	return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** The "Distribution" panel: for each metric, a strip per config with one dot per run and a mark on the median. A filled
 * dot is a run whose check passed, a hollow dot a run whose check failed. The Runs table holds the same values as text. */
export function renderDistribution(ev) {
	const started = ev.runs.filter((run) => run.status !== 'skipped' && run.status !== 'interrupted');
	const names = (ev.configs ?? []).map((config) => config.name);
	const figures = SPREAD.flatMap(([label, metricOf, format]) => {
		const points = started.flatMap((run) => {
			const value = metricOf(run);
			return typeof value === 'number' && Number.isFinite(value) ? [{ run, value }] : [];
		});
		if (points.length < 2) return [];
		const end = niceMax(Math.max(...points.map((point) => point.value)));
		const at = (n) => ((n / end) * 100).toFixed(2) + '%';
		const summary = [];
		const rows = names.flatMap((name) => {
			const own = points.filter((point) => point.run.config === name);
			if (!own.length) return [];
			const middle = median(own.map((point) => point.value));
			summary.push(name + ' : médiane ' + format(middle));
			const dots = own.map(({ run, value }, index) => {
				const state = run.acceptance?.passed === true ? 'pass' : run.acceptance?.passed === false ? 'fail' : 'none';
				const verdict = state === 'pass' ? 'réussi' : state === 'fail' ? 'échoué' : 'non vérifié';
				return '<i class="ev-dot" data-state="' + state + '" style="left:' + at(value) + ';--lane:' + ((index % 5) - 2) + '" title="' + esc(run.id) + ' · ' + esc(format(value)) + ' · ' + verdict + '"></i>';
			});
			return ['<div class="ev-dist-row"><span class="ev-dist-name">' + esc(name) + '</span><div class="ev-strip"><i class="ev-median" style="left:' + at(middle) + '" title="médiane ' + esc(format(middle)) + '"></i>' + dots.join('') + '</div><span class="ev-dist-mid">' + esc(format(middle)) + '</span></div>'];
		});
		const ticks = [0, end / 2, end].map((n, index) => '<span style="left:' + at(n) + '" data-edge="' + ['start', 'middle', 'end'][index] + '">' + esc(format(n)) + '</span>');
		return ['<figure class="ev-dist" role="img" aria-label="' + esc(label + ' par run. ' + summary.join(', ') + '.') + '"><figcaption>' + esc(label) + '</figcaption>' + rows.join('') + '<div class="ev-dist-row" aria-hidden="true"><span></span><div class="ev-axis">' + ticks.join('') + '</div><span></span></div></figure>'];
	});
	if (!figures.length) return '';
	const key = '<p class="ev-dist-key"><span><i class="ev-dot" data-state="pass"></i>vérification réussie</span><span><i class="ev-dot" data-state="fail"></i>vérification échouée</span><span><i class="ev-median"></i>médiane, sa valeur à droite</span><span>Valeurs exactes : tableau Runs.</span></p>';
	return '<section class="panel"><h3>Distribution</h3>' + key + '<div class="ev-dist-grid">' + figures.join('') + '</div></section>';
}

/** The whole view for one eval: header panel, what is evaluated, comparison panel, variants panel, runs panel.
 * `patches`: the text of each edits.patch, by config name. `base`: the folder of the eval under `evals/`. `labels`: the
 * labels of labels.json. `graders`: the options of the "Correcteurs" panel (renderGraders). */
export function renderEval(ev, patches = {}, base = undefined, labels = [], graders = {}) {
	const started = ev.runs.filter((run) => run.status !== 'skipped' && run.status !== 'interrupted');
	const passed = started.filter((run) => run.acceptance?.passed).length;
	const seconds = started.reduce((total, run) => total + (run.wallSec ?? 0), 0);
	const tested = started.filter((run) => run.acceptance?.tests?.total > 0 && !run.acceptance.infra);
	const infra = started.filter((run) => run.acceptance?.infra).length;
	const repo = String(ev.spec?.task?.repo ?? '').split('/').filter(Boolean).at(-1) ?? '';
	const line = esc(ev.name) + ' · ' + esc(repo) + '@' + esc(String(ev.baseSha).slice(0, 7)) + ' · ' + started.length + ' runs × ' + ev.configs.length + ' configs · ' + ev.spent.toFixed(2) + ' $ dépensés';
	const stats =
		stat('Runs', String(started.length)) +
		stat('Réussite', passed + '/' + started.length) +
		(tested.length ? stat('Tests passés', percent(tested.reduce((sum, run) => sum + run.acceptance.tests.passed, 0) / tested.reduce((sum, run) => sum + run.acceptance.tests.total, 0))) : '') +
		(infra ? stat('Échecs infra', String(infra)) : '') +
		stat('Coût total', ev.spent.toFixed(2) + ' $') +
		stat('Durée', Math.round(seconds / 60) + ' min');
	// With a work queue, the labeling panel comes first: the person came to label.
	const labelling = renderGraders(ev, labels, { ...graders, base });
	const first = graders.queue ? labelling : '';
	return (
		'<section class="panel"><p class="ev-line">' + line + '</p><dl class="stat-grid">' + stats + '</dl></section>' +
		first +
		renderEvaluated([{ ev, base }]) +
		'<section class="panel"><h3>Comparaison</h3>' + termLine([['réussite', 'reussite'], ...(ev.configs.some((config) => config.grades) ? [['constats', 'remarques']] : [])]) + '<div class="ev-scroll">' + renderComparison(ev) + '</div></section>' +
		renderDistribution(ev) +
		renderEdits(ev, patches) +
		'<section class="panel"><h3>Runs</h3><div class="ev-scroll">' + renderRuns(ev, base) + '</div></section>' +
		(graders.queue ? '' : labelling)
	);
}

const VERDICT = {
	better: ['mieux', 'positive'],
	worse: ['moins bien', 'negative'],
	same: ['pareil', 'neutral'],
	borderline: ['indécis', 'warning']
};

/** The "Fichiers surveillés" panel, from eval-runner/out/watch/state.json: the last measure of each watched file. */
export function renderWatch(state) {
	const entries = Object.entries(state ?? {});
	if (!entries.length) return '';
	const rows = entries.map(([name, saved]) => {
		const [label, tone] = saved.verdict ? (VERDICT[saved.verdict] ?? [saved.verdict, 'neutral']) : ['copie seule', 'neutral'];
		const id = saved.evalDir ? String(saved.evalDir).split('/').filter(Boolean).at(-1) : '';
		const link = id ? '<a href="#evals/' + esc(id) + '">→ mesure</a>' : '';
		const day = saved.at ? new Date(saved.at).toLocaleDateString('fr-FR') : '—';
		return '<tr><td>' + esc(saved.label ?? name) + '</td><td>' + pill(label, tone) + '</td><td>' + esc(day) + '</td><td>' + link + '</td></tr>';
	});
	return '<section class="panel"><h3>Fichiers surveillés</h3><div class="ev-scroll"><table class="ev-table"><thead><tr><th scope="col">Fichier</th><th scope="col">Dernière mesure</th><th scope="col">Date</th><th scope="col"></th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div></section>';
}

/** The path of an eval folder under `evals/`. An id of a campaign eval holds slashes: each segment is encoded, not the slashes. */
export const evalPath = (id) => String(id).split('/').map(encodeURIComponent).join('/');

const CAMPAIGN_STATUS = {
	done: ['terminée', 'positive'],
	interrupted: ['interrompue', 'warning'],
	running: ['en cours', 'info']
};

/** The "Campagnes" panel, from evals/campaigns/index.json. */
export function renderCampaignList(campaigns) {
	if (!campaigns?.length) return '';
	const rows = campaigns.map((item) => {
		const [label, tone] = CAMPAIGN_STATUS[item.status] ?? [item.status, 'neutral'];
		const day = new Date(item.generatedAt).toLocaleDateString('fr-FR');
		return (
			'<tr><td>' + esc(item.name) + '</td><td>' + pill(label, tone) + '</td><td>' + esc(day) + '</td><td>' + item.specs.length + ' specs × ' + item.configs.length + ' configs</td><td>' + item.runs + ' runs</td><td>' + Number(item.cost).toFixed(2) + ' $</td>' +
			'<td><a href="#evals/campaigns/' + esc(encodeURIComponent(item.id)) + '">→ campagne</a></td></tr>'
		);
	});
	return '<section class="panel"><h3>Campagnes</h3><div class="ev-scroll"><table class="ev-table"><thead><tr><th scope="col">Campagne</th><th scope="col">Statut</th><th scope="col">Date</th><th scope="col">Plan</th><th scope="col">Runs</th><th scope="col">Coût</th><th scope="col"></th></tr></thead><tbody>' + rows.join('') + '</tbody></table></div></section>';
}

// A value that rounds to zero gets a plus sign, never "−0".
const signed = (value, digits) => {
	const text = Math.abs(value).toFixed(digits);
	return (value < 0 && Number(text) !== 0 ? '−' : '+') + text;
};
const points = (value) => signed(Math.round(value * 100), 0) + ' pts';
const dollars = (value) => signed(value, 2) + ' $';
// An interval that leaves 0 gives a tone. `lowIsGood`: a drop is the better result (the cost).
const toneOf = ([low, high], lowIsGood) => (low > 0 ? (lowIsGood ? 'negative' : 'positive') : high < 0 ? (lowIsGood ? 'positive' : 'negative') : 'neutral');
const pValue = (p) => (typeof p === 'number' ? ' <span class="ev-range">p ' + (p < 0.001 ? '&lt;0.001' : p.toFixed(2)) + '</span>' : '');

// One line of a campaign cell: a label, the difference, its interval and its p-value.
function campaignLine(label, stat, format, lowIsGood) {
	const [low, high] = stat.ci.map((value) => format(value).replace(/ (pts|\$)$/, ''));
	return '<span class="ev-range">' + label + '</span> ' + pill(format(stat.diff), toneOf(stat.ci, lowIsGood)) + ' <span class="ev-range">[' + low + ', ' + high + ']</span>' + pValue(stat.p);
}

// One cell of the campaign table: the pass rate, the median cost, the median tool calls and the findings per run of each
// grader, each against the reference.
const wide = (html) => '<div class="ev-cl ev-wide">' + html + '</div>';

function campaignCell(cell, more = '') {
	if (!cell) return '<td>—</td>';
	const lines = [campaignLine('réussite', cell.pass, points, false)];
	if (cell.metrics?.cost) lines.push(campaignLine('coût', cell.metrics.cost, dollars, true));
	if (cell.metrics?.toolCalls) lines.push(campaignLine('appels', cell.metrics.toolCalls, (value) => signed(value, 1), true));
	// The findings per run of each grader: a finer signal than the flagged runs. A report saved before the count has none.
	for (const [name, grader] of Object.entries(cell.graders ?? {})) if (grader.findings) lines.push(campaignLine('constats ' + esc(name), grader.findings, (value) => signed(value, 2), true));
	// The grades that cannot judge are out of the counts above.
	for (const [name, grader] of Object.entries(cell.graders ?? {})) if (grader.unknown) lines.push(wide('<span class="ev-range">' + esc(name) + ' : ' + grader.unknown.config + ' contre ' + grader.unknown.reference + ' inconnus, hors des comptes</span>'));
	// The share of runs that pass each trajectory expectation, in points.
	for (const [name, rule] of Object.entries(cell.expectations ?? {})) lines.push(campaignLine('règle ' + esc(name), rule, points, false));
	lines.push(wide('<span class="ev-range">' + cell.pass.config.passed + '/' + cell.pass.config.n + ' contre ' + cell.pass.reference.passed + '/' + cell.pass.reference.n + '</span>'));
	// A grid aligns the label, the difference, the interval and the p of each line.
	return '<td><div class="ev-cg">' + lines.map((line) => (line.startsWith('<div') ? line : '<div class="ev-cl">' + line + '</div>')).join('') + '</div>' + more + '</td>';
}

// The test that most failed runs of a config share. An infra failure says nothing about the config.
function frequentFailure(ev, name) {
	const runs = (ev?.runs ?? []).filter((run) => run.config === name && run.acceptance && !run.acceptance.infra);
	const counts = new Map();
	for (const run of runs) for (const test of new Set(run.acceptance.passed ? [] : (run.acceptance.failed ?? []))) counts.set(test, (counts.get(test) ?? 0) + 1);
	const [top] = [...counts].sort((a, b) => b[1] - a[1]);
	if (!top) return '';
	return '<p class="ev-top">échoue surtout sur : <span title="' + esc(top[0]) + '">' + esc(top[0]) + '</span> (' + top[1] + (top[1] > 1 ? ' runs' : ' run') + ' sur ' + runs.length + ')</p>';
}

const LEVEL = { net: ['net', 'info'], trend: ['tendance', 'warning'], none: ['pas d’écart', 'neutral'] };

function renderVerdicts(report, evals) {
	const items = report.configs.map((config) => {
		const { level, text } = verdictOf(config.name, config.pooled);
		const { pass } = config.pooled;
		const out = pass.infra;
		// A report saved before the field counts them as failures.
		const infra = out ? out.config + out.reference : Object.values(evals).flatMap((ev) => ev?.runs ?? []).filter((run) => (run.config === config.name || run.config === report.reference) && run.acceptance?.infra).length;
		const many = infra > 1;
		const panne = infra + (many ? ' pannes d’infra ' : ' panne d’infra ');
		const warning = infra === 0 ? '' : ' ' + panne + (out ? (many ? 'écartées' : 'écartée') + ' du calcul de la réussite : à revérifier (' + (many ? 'comptées' : 'comptée') + ' en échec : ' + pass.config.passed + '/' + (pass.config.n + out.config) + ' contre ' + pass.reference.passed + '/' + (pass.reference.n + out.reference) + ').' : (many ? 'comptent comme des échecs' : 'compte comme un échec') + ' : à revérifier.');
		return '<li>' + pill(...LEVEL[level]) + ' <span>' + esc(text + warning) + '</span></li>';
	});
	return '<section class="panel"><h3>Verdict</h3><p class="note">Face à la référence ' + esc(report.reference) + help('reference') + ', toutes tâches réunies. Net ou tendance' + help('verdict') + '</p><ul class="ev-verdicts">' + items.join('') + '</ul></section>';
}

/** The view of one campaign: the verdicts, what is evaluated, then a row per config, a column per spec and a pooled column. Each cell is the difference to the
 * reference with its 95 % interval. A spec heading links to the eval view of that spec. `evals`: the saved eval of each
 * spec, by spec name. */
export function renderCampaign(campaign, evals = {}) {
	const statuses = {};
	for (const result of campaign.results ?? []) statuses[result.status] = (statuses[result.status] ?? 0) + 1;
	const counts = Object.entries(statuses).map(([name, count]) => count + ' ' + name).join(', ');
	const line = esc(campaign.name) + ' · réf. ' + esc(campaign.reference) + ' · ' + (campaign.results?.length ?? 0) + ' runs (' + esc(counts) + ') · ' + Number(campaign.spent ?? 0).toFixed(2) + ' $ dépensés';
	const intro = '<section class="panel"><p class="ev-line">' + line + '</p></section>';
	const report = campaign.report;
	const specs = campaign.specs ?? [];
	const evaluated = renderEvaluated(specs.map((spec) => ({ ev: evals[spec.name], base: 'campaigns/' + campaign.id + '/' + spec.name })), campaign.configs);
	if (!report?.configs?.length) return intro + evaluated + '<section class="panel"><p class="wsum">Pas de rapport : aucun run jugé pour comparer.</p></section>';
	const head =
		'<tr><th scope="col">Config</th>' +
		specs.map((spec) => '<th scope="col"><a href="#evals/campaigns/' + esc(encodeURIComponent(campaign.id)) + '/' + esc(encodeURIComponent(spec.name)) + '">' + esc(spec.name) + '</a></th>').join('') +
		'<th scope="col">Cumul</th></tr>';
	const rows = report.configs.map((config) => '<tr><th scope="row">' + esc(config.name) + '</th>' + specs.map((spec) => campaignCell(config.perSpec[spec.name], frequentFailure(evals[spec.name], config.name))).join('') + campaignCell(config.pooled) + '</tr>');
	const note = 'Écart au regard de la config de référence (' + esc(report.reference) + '), intervalle à 95 % par rééchantillonnage (' + report.resamples + ' tirages). Réussite en points, coût médian en dollars, appels d\'outil en médiane ; p : test exact de Fisher (réussite) ou de permutation stratifié par tâche.';
	return intro + renderVerdicts(report, evals) + evaluated + '<section class="panel"><h3>Comparaison à la référence</h3>' + termLine([['réussite', 'reussite'], ['référence', 'reference'], ['[IC 95 %]', 'ic95'], ['p', 'p'], ['constats par run', 'remarques'], ['puissance', 'puissance']]) + '<div class="ev-scroll"><table class="ev-table ev-campaign"><thead>' + head + '</thead><tbody>' + rows.join('') + '</tbody></table></div><p class="ev-legend">' + note + '</p></section>';
}
