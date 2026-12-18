// The "Lancer" and "En cours" views. The render functions are pure: they return HTML strings, so Node tests cover them.
// Every string that comes from a spec, a config or a log goes through esc(). mountLaunch wires them to the page.
import { esc } from './adapt.mjs';
import { pill, stat } from './ui.mjs';

const dollars = (value) => value.toLocaleString('fr-FR', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' $';
const plural = (count, one, many = one + 's') => count + ' ' + (count > 1 ? many : one);
function duration(sec) {
	const minutes = Math.max(1, Math.round(sec / 60));
	return minutes < 60 ? minutes + ' min' : Math.floor(minutes / 60) + ' h ' + String(minutes % 60).padStart(2, '0');
}

/** The likely spend and time of a campaign. The maximum comes from the runner (--dry-run --json). */
export function estimate(tasks, configs, runs, graders) {
	let usd = 0;
	let sec = 0;
	const perTask = configs.length * runs;
	for (const task of tasks) {
		for (const name of configs) {
			const config = task.configs.find((entry) => entry.name === name);
			usd += runs * (config?.usd ?? task.perRunUsd);
			sec = sec === undefined || config?.sec === undefined ? undefined : sec + runs * config.sec;
		}
		const grading = task.graders.filter((grader) => graders.includes(grader.name)).reduce((sum, grader) => sum + (grader.usd === undefined ? (task.gradersUsd ?? 0) : perTask * grader.usd), 0);
		// The runner stops the graders of a task at their budget.
		usd += Math.min(grading, task.gradersUsd ?? Infinity);
	}
	return { runs: tasks.length * perTask, usd: Math.round(usd * 100) / 100, ...(sec === undefined ? {} : { sec: Math.round(sec) }) };
}

/** Every config of the tasks, with the names of the tasks that lack it. A campaign needs a config in each task. */
export function sharedConfigs(tasks) {
	const configs = new Map();
	for (const task of tasks) for (const config of task.configs) if (!configs.has(config.name)) configs.set(config.name, config);
	return [...configs.values()].map(({ name, description }) => ({
		name,
		...(description === undefined ? {} : { description }),
		missingIn: tasks.filter((task) => !task.configs.some((config) => config.name === name)).map((task) => task.name)
	}));
}

const suiteOf = (suites, state) => suites.find((suite) => suite.name === state.suite);
const tasksOf = (suites, state) => (suiteOf(suites, state)?.tasks ?? []).filter((task) => state.tasks.includes(task.name));

/** The graders of the tasks, by name. The cost per run is the mean of the tasks that know it. */
function gradersOf(tasks) {
	const graders = new Map();
	for (const task of tasks) {
		for (const { name, description, usd } of task.graders) {
			const known = graders.get(name) ?? { name, description, costs: [] };
			if (usd !== undefined) known.costs.push(usd);
			graders.set(name, known);
		}
	}
	return [...graders.values()];
}

/** The selection, with only what the suites offer. A missing field gets its default. */
export function normalize(suites, state) {
	const suite = suiteOf(suites, state) ?? suites.find((entry) => entry.tasks.length > 0) ?? suites[0];
	const same = suite?.name === state.suite || state.suite === undefined;
	const all = suite?.tasks.map((task) => task.name) ?? [];
	const tasks = same && state.tasks ? all.filter((name) => state.tasks.includes(name)) : all;
	const chosen = (suite?.tasks ?? []).filter((task) => tasks.includes(task.name));
	const shared = sharedConfigs(chosen).filter((config) => config.missingIn.length === 0).map((config) => config.name);
	const configs = same && state.configs ? shared.filter((name) => state.configs.includes(name)) : shared.slice(0, 2);
	const names = gradersOf(chosen).map((grader) => grader.name);
	return {
		suite: suite?.name,
		tasks,
		configs,
		reference: configs.includes(state.reference) ? state.reference : configs[0],
		graders: same && state.graders ? names.filter((name) => state.graders.includes(name)) : names,
		runs: Number.isInteger(state.runs) && state.runs >= 1 && state.runs <= 20 ? state.runs : 3,
		concurrency: Number.isInteger(state.concurrency) && state.concurrency >= 1 && state.concurrency <= 16 ? state.concurrency : 1,
		retries: Number.isInteger(state.retries) && state.retries >= 0 && state.retries <= 5 ? state.retries : 0
	};
}

/** Why the campaign cannot start, or undefined. */
export function blockReason(state) {
	if (state.tasks.length === 0) return 'Choisissez une tâche ou plus.';
	if (state.configs.length < 2) return 'Il faut deux configs ou plus : une campagne les compare.';
	return undefined;
}

const choice = (type, group, name, checked, text, { disabled = false, label = '' } = {}) =>
	'<label class="la-choice"' + (disabled ? ' data-off' : '') + '><input type="' + type + '" id="launch-' + group + '-' + esc(name) + '" name="launch-' + group + '" data-group="' + group + '" value="' + esc(name) + '"' + (checked ? ' checked' : '') + (disabled ? ' disabled' : '') + (label ? ' aria-label="' + esc(label) + '"' : '') + '>' +
	'<span><span class="la-name">' + esc(name) + '</span>' + (text ? ' <span class="la-text">' + text + '</span>' : '') + '</span></label>';

/** What a task asks and how it is checked. */
export function renderTask(task) {
	const count = task.hiddenTests.length;
	const check = count > 0 ? 'vérifié par ' + plural(count, 'fichier de tests cachés', 'fichiers de tests cachés') : 'vérifié par une commande';
	return (
		'<details class="la-task" data-task="' + esc(task.name) + '"><summary>' + esc(task.name) + ' <span class="la-text">' + (task.summary ? esc(task.summary) + ' · ' : '') + check + '</span></summary>' +
		'<h4>Demande à l’agent</h4><pre class="la-pre">' + esc(task.prompt) + '</pre>' +
		(count > 0 ? '<h4>Tests cachés</h4><ul class="la-list">' + task.hiddenTests.map((path) => '<li>' + esc(path) + '</li>').join('') + '</ul>' : '') +
		'<h4>Commande de vérification</h4><pre class="la-pre">' + esc(task.acceptance) + '</pre></details>'
	);
}

const row = (title, body, note = '') => '<fieldset class="la-row"><legend>' + title + '</legend><div class="la-body">' + body + (note ? '<p class="note">' + note + '</p>' : '') + '</div></fieldset>';

/** The content of the estimate line: the page refreshes it alone while a number is typed. */
export function renderEstimate(suites, state) {
	const { runs, usd, sec } = estimate(tasksOf(suites, state), state.configs, state.runs, state.graders);
	return plural(runs, 'run') + ' · ≈ ' + dollars(usd) + ' · ' + (sec === undefined ? 'durée inconnue' : '≈ ' + duration(sec) + ' de runs');
}

/** The form. `state` is a normalized selection, plus `busy` (the maximum is being computed) and `error`. */
export function renderLaunch(suites, state) {
	if (suites.length === 0) return '<section class="panel"><p class="wsum">Aucune suite. Ajoutez le dossier de vos specs dans <code>"suites"</code> de <code>~/.config/session-explorer/config.json</code>, puis rechargez.</p></section>';
	const suite = suiteOf(suites, state);
	const tasks = tasksOf(suites, state);
	const graders = gradersOf(tasks);
	const reason = blockReason(state);
	const options = suites.map((entry) => '<option value="' + esc(entry.name) + '"' + (entry.name === state.suite ? ' selected' : '') + '>' + esc(entry.name) + '</option>').join('');
	const errors = suite.errors.length > 0 ? '<details class="la-task" data-task=" errors"><summary>' + plural(suite.errors.length, 'fichier écarté', 'fichiers écartés') + '</summary><ul class="la-list">' + suite.errors.map((error) => '<li><b>' + esc(error.file) + '</b> : ' + esc(error.message) + '</li>').join('') + '</ul></details>' : '';
	return (
		'<form class="panel la-form" id="launch-form">' +
		row('Suite', '<div><select id="launch-suite" aria-label="Suite">' + options + '</select> <span class="la-text">' + plural(suite.tasks.length, 'tâche') + '</span></div>' + errors) +
		row('Tâches', suite.tasks.map((task) => '<div class="la-taskrow">' + '<input type="checkbox" id="launch-task-' + esc(task.name) + '" data-group="task" value="' + esc(task.name) + '" aria-label="' + esc(task.name) + '"' + (state.tasks.includes(task.name) ? ' checked' : '') + '>' + renderTask(task) + '</div>').join('') || '<span class="la-text">aucune</span>') +
		row('Configs', sharedConfigs(tasks).map((config) => choice('checkbox', 'config', config.name, state.configs.includes(config.name), (config.description ? esc(config.description) : '') + (config.missingIn.length > 0 ? ' <i>absente de ' + esc(config.missingIn.join(', ')) + '</i>' : ''), { disabled: config.missingIn.length > 0 })).join('') || '<span class="la-text">aucune</span>') +
		row('Référence', state.configs.map((name) => choice('radio', 'reference', name, name === state.reference, '')).join('') || '<span class="la-text">aucune</span>', 'Les autres configs sont comparées à la référence.') +
		row('Runs', '<div><input type="number" id="launch-runs" min="1" max="20" step="1" required value="' + esc(state.runs) + '" aria-label="Runs par config et par tâche"> <span class="la-text">par config et par tâche</span></div>') +
		row('En parallèle', '<div><input type="number" id="launch-concurrency" min="1" max="16" step="1" required value="' + esc(state.concurrency) + '" aria-label="Runs en parallèle"> <span class="la-text">runs à la fois</span></div>', 'Plus de runs à la fois : la campagne finit plus tôt, mais Docker et les limites de débit de l’API sont plus chargés. Le plafond de dépense ne change pas.') +
		row('Nouvelles tentatives', '<div><input type="number" id="launch-retries" min="0" max="5" step="1" required value="' + esc(state.retries) + '" aria-label="Nouvelles tentatives par run"> <span class="la-text">par run, après une panne passagère</span></div>', 'Une panne passagère : API surchargée, agent tué par un signal. Un run qui échoue sa vérification n’est pas relancé. Une tentative ne démarre jamais au-delà du plafond.') +
		row('Correcteurs', graders.map((grader) => {
			const cost = grader.costs.length === 0 ? 'coût inconnu' : '≈ ' + dollars(grader.costs.reduce((sum, usd) => sum + usd, 0) / grader.costs.length) + ' par run';
			return choice('checkbox', 'grader', grader.name, state.graders.includes(grader.name), (grader.description ? esc(grader.description) + ' ' : '') + cost);
		}).join('') || '<span class="la-text">aucun</span>') +
		row('Estimation', '<output id="launch-estimate" class="la-estimate">' + renderEstimate(suites, state) + '</output>', 'D’après vos runs passés, sinon le plafond de chaque run. Le maximum s’affiche avant le départ.') +
		'<div class="la-actions"><button class="btn play" id="launch-go" type="submit"' + (reason || state.busy ? ' disabled' : '') + '>' + (state.busy ? 'Calcul du maximum…' : 'Lancer') + '</button>' +
		(reason ? '<span class="la-text">' + reason + '</span>' : '') + '</div>' +
		(state.error ? '<p class="la-error" role="alert">' + esc(state.error) + '</p>' : '') +
		'</form>'
	);
}

/** The panel before the start. Only its button starts the campaign. */
export function renderConfirm(plan, state) {
	const open = plan.gradersUsd === null;
	return (
		'<section class="panel la-confirm" id="launch-confirm" role="group" aria-label="Confirmer le lancement" tabindex="-1"><h3>Dépense maximale</h3>' +
		'<p class="la-max">' + dollars(plan.maxUsd + (plan.gradersUsd ?? 0)) + (open ? ' <small>+ correcteurs</small>' : '') + '</p>' +
		'<p class="wsum">' + plural(plan.runs, 'run') + ' : ' + plural(state.tasks.length, 'tâche') + ', configs ' + esc(state.configs.join(', ')) + ', référence ' + esc(state.reference) + ', ' + esc(state.concurrency ?? 1) + ' en parallèle, ' + plural(state.retries ?? 0, 'nouvelle tentative', 'nouvelles tentatives') + '. ' +
		(open ? 'Attention : plafond des correcteurs non défini dans une des specs.' : plan.gradersUsd > 0 ? 'Agents ' + dollars(plan.maxUsd) + ', correcteurs ' + dollars(plan.gradersUsd) + '.' : 'Aucun correcteur payant.') + '</p>' +
		'<div class="la-actions"><button class="btn play" id="launch-start" type="button"' + (state.starting ? ' disabled' : '') + '>' + (state.starting ? 'Démarrage…' : 'Lancer la campagne') + '</button>' +
		'<button class="btn" id="launch-cancel" type="button"' + (state.starting ? ' disabled' : '') + '>Annuler</button></div>' +
		(state.error ? '<p class="la-error" role="alert">' + esc(state.error) + '</p>' : '') + '</section>'
	);
}

/** The campaign that runs, or the last one. `armed`: the immediate stop shows its warning. */
export function renderCurrent(current, { armed = false, error } = {}) {
	if (current.id === undefined) return '<section class="panel"><p class="wsum">Aucune campagne.</p></section>';
	const { exitCode } = current;
	// The runner exits with 1 when a run of a finished campaign is in error, and with 130 after a stop.
	const failed = exitCode !== undefined && exitCode !== 0 && exitCode !== 130 && current.status !== 'done';
	const state = current.running ? pill('En cours', 'info')
		: failed ? pill('arrêt, code ' + exitCode, 'negative')
		: current.resumable || exitCode === 130 ? pill('interrompue', 'warning')
		: exitCode ? pill('terminée, avec des erreurs', 'warning') : pill('terminée', 'positive');
	const result = current.planned > 0 ? '<a class="la-link" href="#evals/campaigns/' + esc(encodeURIComponent(current.id)) + '">→ résultats</a>' : '';
	let actions = '';
	if (current.stopping === 'now') {
		actions = '<p class="wsum">Arrêt immédiat en cours.</p>';
	} else if (current.running && armed) {
		actions = '<p class="wsum">Les runs en cours s’arrêtent tout de suite : leur dépense est perdue et les correcteurs ne tournent pas.</p>' +
			'<div class="la-actions"><button class="btn" id="run-stop-confirm" type="button">Arrêter maintenant</button><button class="btn" id="run-stop-cancel" type="button">Annuler</button></div>';
	} else if (current.running) {
		actions = '<div class="la-actions">' + (current.stopping ? '<span class="la-text">Arrêt demandé : le run en cours se termine, puis les correcteurs.</span>' : '<button class="btn" id="run-stop" type="button">Arrêter après le run en cours</button>') + '<button class="btn" id="run-stop-now" type="button">Arrêter maintenant…</button></div>';
	} else if (current.resumable) {
		actions = '<div class="la-actions"><button class="btn play" id="run-resume" type="button">Reprendre</button></div>';
	}
	return (
		'<section class="panel la-run"><div class="la-head"><h3>' + esc(current.id) + '</h3>' + state + result + '</div>' +
		'<dl class="stat-grid">' + stat('Runs', current.planned > 0 ? current.done + ' / ' + current.planned : '—') + stat('Dépense', dollars(current.spent)) +
		(current.startedAt ? stat('Départ', esc(new Date(current.startedAt).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' }))) : '') + '</dl>' +
		actions + (error ? '<p class="la-error" role="alert">' + esc(error) + '</p>' : '') +
		'<h4>Journal</h4><pre class="la-pre la-log" id="run-log" tabindex="0" aria-label="Journal de la campagne">' + esc(current.log.join('\n')) + '</pre></section>'
	);
}

/**
 * Wire the two views. `onCurrent(visible)` tells whether the "En cours" tab shows, `onEnd()` that a campaign ended, and
 * `go(hash)` changes the view.
 */
export function mountLaunch({ launchRoot, runRoot, onCurrent, onEnd, go }) {
	const token = document.querySelector('meta[name="launch-token"]')?.content;
	let suites;
	let state = {};
	let current;
	let armed = false;
	let runError;
	let netError;
	let timer;

	async function api(path, body) {
		const headers = { 'x-launch-token': token ?? '', ...(body === undefined ? {} : { 'content-type': 'application/json' }) };
		const response = await fetch('/api/' + path, body === undefined ? { headers } : { method: 'POST', headers, body: JSON.stringify(body) });
		const value = await response.json().catch(() => ({}));
		if (response.status === 403) throw new Error('Le serveur a redémarré : rechargez la page.');
		if (!response.ok) throw new Error(value.error ?? 'Erreur ' + response.status);
		return value;
	}
	// A new render keeps the focus, the open tasks and the scroll of the log.
	function paint(root, html) {
		if (root.lastHtml === html) return;
		const focus = document.activeElement && root.contains(document.activeElement) ? document.activeElement.id : '';
		const open = [...root.querySelectorAll('details[open]')].map((entry) => entry.dataset.task);
		const log = root.querySelector('#run-log');
		const scroll = log && log.scrollTop + log.clientHeight < log.scrollHeight - 8 ? log.scrollTop : undefined;
		root.innerHTML = html;
		root.lastHtml = html;
		for (const entry of root.querySelectorAll('details')) if (open.includes(entry.dataset.task)) entry.open = true;
		const next = root.querySelector('#run-log');
		if (next) next.scrollTop = scroll ?? next.scrollHeight;
		if (focus) document.getElementById(focus)?.focus({ preventScroll: true });
	}
	const request = () => ({ suite: state.suite, tasks: state.tasks, configs: state.configs, reference: state.reference, runs: state.runs, graders: state.graders, concurrency: state.concurrency, retries: state.retries });
	function paintLaunch() {
		const choices = normalize(suites, state);
		state = { ...state, ...choices };
		paint(launchRoot, state.plan ? renderConfirm(state.plan, { ...state, ...state.plan.measured }) : renderLaunch(suites, state));
	}
	function paintRun() {
		if (current) paint(runRoot, renderCurrent(current, { armed, error: runError ?? netError }));
		else if (netError) paint(runRoot, '<section class="panel"><p class="la-error" role="alert">' + esc(netError) + '</p></section>');
	}

	async function refresh() {
		clearTimeout(timer);
		const was = current?.running;
		try {
			current = await api('campaigns/current');
		} catch (error) {
			netError = error.message;
			paintRun();
			again();
			return;
		}
		netError = undefined;
		if (!current.running) armed = false;
		onCurrent(current.running || current.resumable || current.exitCode !== undefined);
		paintRun();
		if (was && !current.running) onEnd();
		again();
	}
	// Every 2 s while a campaign runs and the page shows, also after a request that failed.
	function again() {
		clearTimeout(timer);
		if (current?.running && document.visibilityState === 'visible') timer = setTimeout(refresh, 2000);
	}

	launchRoot.addEventListener('change', (event) => {
		const { id, dataset, value, checked } = event.target;
		if (id === 'launch-suite') state = { suite: value, runs: state.runs, concurrency: state.concurrency, retries: state.retries, tasks: undefined, configs: undefined, graders: undefined };
		else if (dataset.group === 'reference') state.reference = value;
		else if (dataset.group) {
			const field = dataset.group + 's';
			state[field] = checked ? [...state[field], value] : state[field].filter((name) => name !== value);
		} else return;
		state.error = undefined;
		paintLaunch();
	});
	// A number that is being typed refreshes the estimate only: a paint would lose the caret, or the focus that moves on Tab.
	launchRoot.addEventListener('input', (event) => {
		const field = { 'launch-runs': 'runs', 'launch-concurrency': 'concurrency', 'launch-retries': 'retries' }[event.target.id];
		if (!field || !event.target.validity.valid) return;
		state[field] = Number(event.target.value);
		document.getElementById('launch-estimate').innerHTML = renderEstimate(suites, state);
	});
	launchRoot.addEventListener('submit', async (event) => {
		event.preventDefault();
		if (state.busy || blockReason(state)) return;
		state = { ...state, busy: true, error: undefined };
		paintLaunch();
		// The panel shows, and the start sends, the request that the plan measured.
		const measured = request();
		try {
			const plan = await api('campaigns/plan', measured);
			if (JSON.stringify(request()) === JSON.stringify(measured)) state.plan = { ...plan, measured };
			else state.error = 'La sélection a changé pendant le calcul : relancez-le.';
		} catch (error) {
			state.error = error.message;
		}
		state.busy = false;
		paintLaunch();
		document.getElementById(state.plan ? 'launch-confirm' : 'launch-go')?.focus();
	});
	launchRoot.addEventListener('click', async (event) => {
		const id = event.target.closest('button')?.id;
		if (id === 'launch-cancel') {
			state = { ...state, plan: undefined, error: undefined };
			paintLaunch();
			document.getElementById('launch-go')?.focus();
		}
		if (id !== 'launch-start' || state.starting) return;
		state = { ...state, starting: true, error: undefined };
		paintLaunch();
		try {
			await api('campaigns', { ...state.plan.measured, key: state.plan.key });
			state = { ...state, plan: undefined };
			runError = undefined;
			await refresh();
			go('#running');
		} catch (error) {
			state.error = error.message;
		}
		state.starting = false;
		paintLaunch();
		// The button was disabled, so it lost the focus.
		if (state.error) document.getElementById('launch-start')?.focus();
	});
	runRoot.addEventListener('click', async (event) => {
		const button = event.target.closest('button');
		if (!button) return;
		runError = undefined;
		if (button.id === 'run-stop-now' || button.id === 'run-stop-cancel') {
			armed = button.id === 'run-stop-now';
			paintRun();
			document.getElementById(armed ? 'run-stop-confirm' : 'run-stop-now')?.focus();
			return;
		}
		button.disabled = true;
		try {
			if (button.id === 'run-stop') await api('campaigns/current/stop', { now: false });
			if (button.id === 'run-stop-confirm') await api('campaigns/current/stop', { now: true });
			if (button.id === 'run-resume') await api('campaigns', { resume: current.id });
			armed = false;
		} catch (error) {
			runError = error.message;
		}
		await refresh();
		// The same HTML is not painted again, so the button comes back here.
		if (runError || button.id === 'run-resume') button.disabled = false;
	});
	document.addEventListener('visibilitychange', () => {
		if (document.visibilityState === 'visible') refresh();
		else clearTimeout(timer);
	});

	return {
		refresh,
		async showLaunch() {
			try {
				suites = await api('suites');
				// The specs may have changed: the maximum is computed again.
				if (!state.starting) state = { ...state, plan: undefined };
				paintLaunch();
			} catch (error) {
				paint(launchRoot, '<section class="panel"><p class="la-error" role="alert">' + esc(token ? error.message : 'Le lancement demande le serveur : node build.ts --serve') + '</p></section>');
			}
		},
		async showRun() {
			await refresh();
			paintRun();
		}
	};
}
