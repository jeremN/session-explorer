// The terms of the results pages. help(key) of ui.mjs opens one of them.
import { esc } from './adapt.mjs';

export const GLOSSARY = {
	reussite: ['Réussite', 'Part des runs dont la vérification passe : la commande de la tâche, souvent avec des tests que l’agent n’a pas vus.'],
	reference: ['Référence', 'La config à laquelle les autres sont comparées. Un écart positif veut dire : plus que la référence.'],
	verdict: ['Net, tendance', 'Net : l’intervalle à 95 % ne contient pas 0 et p est sous 0,05. Tendance : p est sous 0,20, donc à confirmer avec plus de runs. Sinon, pas d’écart mesurable : cela ne prouve pas que les configs se valent.'],
	ic95: ['IC 95 %', 'Intervalle de confiance : les valeurs de l’écart compatibles avec les runs. S’il contient 0, l’écart peut venir du hasard.'],
	p: ['p', 'Chance d’observer un écart au moins aussi grand si les deux configs se valaient. Plus p est petit, moins le hasard suffit à expliquer l’écart.'],
	remarques: ['Constats par run', 'Nombre moyen de constats, c’est-à-dire de problèmes, qu’un correcteur trouve dans le diff d’un run. Moins il y en a, mieux c’est.'],
	puissance: ['Puissance', 'Nombre de runs par config qu’il faudrait pour confirmer l’écart observé 4 fois sur 5. Avec peu de runs, seul un grand écart se voit.']
};

/** The definitions, one popover each. The page adds them once. */
export const renderGlossary = () =>
	Object.entries(GLOSSARY)
		.map(([key, [term, text]]) => '<div class="gloss" id="gloss-' + key + '" popover><b>' + esc(term) + '</b><p>' + esc(text) + '</p></div>')
		.join('');
