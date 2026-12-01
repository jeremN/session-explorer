// The verdict of a campaign row: one sentence in plain language, from the pooled cell of the report. Pure. The text is not
// escaped: the caller does it.

const number = (value, options) => value.toLocaleString('fr-FR', options);
const exact = (digits) => ({ minimumFractionDigits: digits, maximumFractionDigits: digits });
const signed = (value, text) => (value < 0 ? '−' : '+') + text;
const points = (diff) => signed(diff, Math.round(Math.abs(diff) * 100) + ' points');
// A cheap model costs less than a cent per run: show four decimals there.
const money = (value) => number(value, exact(value < 0.01 ? 4 : 2)) + ' $';
const plain = (value) => number(value, { maximumFractionDigits: 2 });
const runsOf = (count) => count + (count > 1 ? ' runs' : ' run');

// A measure: what it is called, and the words of a difference, after "x " (net) and after "x tend à " (trend).
function measuresOf(cell) {
	const more = (diff) => (diff > 0 ? 'plus' : 'moins');
	const list = [{ label: 'la réussite', stat: cell.pass, net: (diff) => 'réussit ' + more(diff) + ' souvent (' + points(diff) + ')', trend: (diff) => 'réussir ' + more(diff) + ' souvent (' + points(diff) + ')' }];
	if (cell.metrics?.cost) {
		const rest = (diff) => ' ' + money(Math.abs(diff)) + ' de ' + more(diff) + ' par run';
		list.push({ label: 'le coût', stat: cell.metrics.cost, net: (diff) => 'coûte' + rest(diff), trend: (diff) => 'coûter' + rest(diff) });
	}
	if (cell.metrics?.toolCalls) {
		const rest = (diff) => ' ' + plain(Math.abs(diff)) + (Math.abs(diff) >= 2 ? ' appels d’outils' : ' appel d’outil') + ' de ' + more(diff) + ' par run';
		list.push({ label: 'les appels d’outils', stat: cell.metrics.toolCalls, net: (diff) => 'fait' + rest(diff), trend: (diff) => 'faire' + rest(diff) });
	}
	for (const [name, grader] of Object.entries(cell.graders ?? {})) {
		// A report saved before the count of findings has the share of flagged runs only.
		const what = grader.findings ? 'remarques ' + name : 'runs avec remarques ' + name;
		const rest = (diff) => ' ' + more(diff) + ' de ' + what + ' (' + (grader.findings ? signed(diff, plain(Math.abs(diff)) + ' par run') : points(diff)) + ')';
		list.push({ label: 'les ' + what, stat: grader.findings ?? grader, net: (diff) => 'a' + rest(diff), trend: (diff) => 'avoir' + rest(diff) });
	}
	return list;
}

// The machine can give 6e-17 for a bound that is 0.
const EPSILON = 1e-9;
function levelOf({ diff, p, ci: [low, high] }) {
	if (Math.abs(diff) < EPSILON || !(p < 0.2)) return 'none';
	return p < 0.05 && (low > EPSILON || high < -EPSILON) ? 'net' : 'trend';
}

const join = (items, word) => (items.length < 2 ? items.join('') : items.slice(0, -1).join(', ') + ' ' + word + ' ' + items.at(-1));

/** The smallest change of a pass rate that the two samples show 4 times out of 5 (alpha 0.05), by the arcsine
 * approximation. Undefined when even 0 % against 100 % would not show. */
export function smallestEffect(rate, n1, n2) {
	const half = ((1.96 + 0.8416) * Math.sqrt(1 / n1 + 1 / n2)) / 2;
	const at = Math.asin(Math.sqrt(rate));
	const drop = at - half >= 0 ? rate - Math.sin(at - half) ** 2 : Infinity;
	const gain = at + half <= Math.PI / 2 ? Math.sin(at + half) ** 2 - rate : Infinity;
	const least = Math.min(drop, gain);
	return Number.isFinite(least) ? least : undefined;
}

function sampleClause({ pass }) {
	const { config, reference } = pass;
	const size = runsOf(config.n) + ' contre ' + reference.n;
	if (levelOf(pass) === 'net') return size + '.';
	const rates = [config.passed / config.n, reference.passed / reference.n];
	// `power`: the runs per config that would confirm the two rates. With other rates than these, it has no figure over 200.
	if (Math.abs(pass.diff) >= EPSILON && rates[0] !== rates[1] && (pass.power === undefined || pass.power > Math.min(config.n, reference.n))) {
		return size + ' : pour confirmer l’écart de réussite (' + points(pass.diff) + '), il faudrait ' + (pass.power === undefined ? 'plus de 200' : 'environ ' + pass.power) + ' runs par config.';
	}
	const least = smallestEffect(rates[1], config.n, reference.n);
	return size + ' : ' + (least === undefined ? 'trop peu de runs pour voir un écart de réussite.' : 'un écart de réussite de moins de ' + Math.round(least * 100) + ' points ne se verrait pas.');
}

/** `level`: 'net' when a measure is net, 'trend' when the best is a trend, else 'none'. */
export function verdictOf(name, cell) {
	const measures = measuresOf(cell).map((measure) => ({ ...measure, level: levelOf(measure.stat) }));
	const of = (level) => measures.filter((measure) => measure.level === level);
	const net = of('net').map(({ net: say, stat }) => say(stat.diff));
	const trend = of('trend').map(({ trend: say, stat }) => 'à ' + say(stat.diff));
	const none = of('none').map(({ label }) => label);
	let text = name;
	if (net.length > 0) text += ' ' + join(net, 'et');
	if (trend.length > 0) text += (net.length > 0 ? ' et' : '') + ' tend ' + join(trend, 'et') + ', à confirmer';
	const flat = none.length > 0 ? 'écart mesurable sur ' + join(none, 'ni') : '';
	if (net.length + trend.length === 0) text += ' ne montre pas d’' + flat;
	else if (flat) text += ', sans ' + flat;
	return { level: net.length > 0 ? 'net' : trend.length > 0 ? 'trend' : 'none', text: text + '. ' + sampleClause(cell) };
}
