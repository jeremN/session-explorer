// The hits of the live search (session-explorer/search.ts), as the items of a list. Pure. Every text is escaped: a
// snippet is the text of a transcript.
import { AGENT_NAMES, esc } from './adapt.mjs';

const KINDS = { prompt: 'demande', assistant: 'réponse', tool: 'outil' };
const STOPPED = {
	results: 'Arrêt au nombre maximal de résultats : précisez la recherche.',
	sessions: 'Arrêt au nombre maximal de sessions lues : précisez la recherche.',
	time: 'Arrêt après le temps maximal : toutes les sessions ne sont pas lues.'
};

/**
 * `result`: the answer of /api/search. `known`: the ids of the sessions of the index. A session that the last build did
 * not write has no page: its hit shows, with no link.
 */
export function renderHits(result, known) {
	const items = result.hits.map((hit) => {
		const day = hit.at ? new Date(hit.at).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '';
		const meta = [AGENT_NAMES[hit.agent] ?? hit.agent, KINDS[hit.kind] ?? hit.kind, day].filter(Boolean).join(' · ');
		const body = '<div class="t">' + esc(hit.snippet) + '</div><div class="m">' + esc(meta) + '</div>';
		if (!known.has(hit.session)) return '<li><div class="sess">' + body + '<div class="tags"><span class="tag">hors de l’index : relancez le build</span></div></div></li>';
		return '<li><a class="sess" href="#' + esc(hit.session) + '@0">' + body + '</a></li>';
	});
	const sessions = result.scanned + (result.scanned > 1 ? ' sessions lues' : ' session lue');
	const found = result.hits.length ? result.hits.length + ' résultat' + (result.hits.length > 1 ? 's' : '') + ', ' + sessions + '.' : 'Aucun résultat dans ' + result.scanned + (result.scanned > 1 ? ' sessions lues' : ' session lue') + '. Essayez un autre mot ou une partie du mot.';
	const head = '<li class="note">' + found + (result.stopped ? ' ' + STOPPED[result.stopped] : '') + '</li>';
	return head + items.join('');
}
