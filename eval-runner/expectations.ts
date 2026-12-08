// The trajectory expectations of a run (session-explorer/expect.ts): the rules of a config, and their verdicts on one run.
import { projectOf } from '../readers/codex.ts';
import type { Unknown } from '../readers/reader.ts';
import type { Step } from '../session-explorer/behavior.ts';
import { checkExpectations, parseExpectations, resolveExpectations, rulesFor } from '../session-explorer/expect.ts';
import type { Origin, ResolvedExpectation, Verdict } from '../session-explorer/expect.ts';
import type { Config, Spec } from './spec.ts';

export type RunVerdict = Verdict & { origin: Origin };
// What the transcript of a run gives to the rules, besides its metrics: all the classes of each step, the skill loads,
// and the tracer verdict of each task that edited.
export type Trajectory = { steps: Step[]; skills: Record<string, number>; brain: Array<'before' | 'after' | 'never'> };

// The rules of the config file, then of the spec, then of the config. A rule of the config file with `projects` applies
// when the repository of the task matches it, as the project of a session does.
export function rulesOf(spec: Pick<Spec, 'task' | 'expectations' | 'fileExpectations'>, config: Pick<Config, 'expectations'>): ResolvedExpectation[] {
	const rules = resolveExpectations([
		{ origin: 'file', entries: parseExpectations(spec.fileExpectations ?? [], 'config file expectations') },
		{ origin: 'spec', entries: parseExpectations(spec.expectations ?? [], 'spec.expectations') },
		{ origin: 'config', entries: parseExpectations(config.expectations ?? [], 'config expectations') }
	]);
	return rulesFor(rules, projectOf(spec.task.repo));
}

// The files of a diff, by their path after the change. git quotes a path with special characters: the rule then sees
// it with its quotes removed and its escapes kept.
export function diffFiles(patch: string): string[] {
	const files = new Set<string>();
	for (const line of patch.split('\n')) {
		const found = /^diff --git (?:"?a\/.*?"?) "?b\/(.*?)"?$/.exec(line);
		if (found) files.add(found[1]);
	}
	return [...files];
}

// The verdicts of one run. A rule that does not apply to the run has no verdict (expect.ts). The diff is the full set of the edited files, so an `edits` rule never gives unknown here.
export function verdictsOf(rules: ResolvedExpectation[], { trajectory, metrics, patch, unknown = [] }: { trajectory: Trajectory; metrics: Record<string, unknown>; patch: string; unknown?: Unknown[] }): Record<string, RunVerdict> | undefined {
	if (!rules.length) return undefined;
	const numbers = Object.fromEntries(Object.entries(metrics).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
	const verdicts = checkExpectations({ ...trajectory, metrics: numbers, edited: { files: diffFiles(patch), complete: true }, unknown }, rules);
	return Object.fromEntries(rules.filter((rule) => verdicts[rule.name]).map((rule) => [rule.name, { ...verdicts[rule.name], origin: rule.origin }]));
}
