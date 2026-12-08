// Computes the behavior counts, the steps and the expectation verdicts of each run again, from the saved transcripts and
// diffs. For an eval of an older runner, or after a change to the command patterns of the spec. The other metrics keep
// their values. The verdicts use the rules saved in eval.json, never the config file of the day. `--expectations F`
// replaces the rules of the saved spec with the array of F, and saves them.
// Usage: node eval-runner/metrics.ts <evalDir> [--expectations <file.json>]
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

import type { CommandPatterns } from '../context-tracer/tracer.ts';
import { parseExpectations } from '../session-explorer/expect.ts';
import type { RawExpectation } from '../session-explorer/expect.ts';
import { rulesOf, verdictsOf } from './expectations.ts';
import { behaviorFiles } from './score.ts';
import { BEHAVIOR_KEYS, aggregate } from './stats.ts';
import type { ConfigStats, RunRecord } from './stats.ts';

type SavedEval = { spec?: { task?: { repo?: string }; commands?: CommandPatterns; expectations?: RawExpectation[]; fileExpectations?: RawExpectation[]; configs?: Array<{ name: string; expectations?: RawExpectation[] }> }; configs?: Array<{ name: string } & Partial<ConfigStats>>; runs: RunRecord[] };

const USAGE = 'Usage: node eval-runner/metrics.ts <evalDir> [--expectations <file.json>]';

export async function main(argv: string[]): Promise<number> {
	const [flag, ...rest] = argv;
	const option = rest[0] === '--expectations' && rest.length === 2 ? rest[1] : undefined;
	if (!flag || flag.startsWith('-') || (rest.length && !option)) {
		console.error(`${flag && flag.startsWith('-') ? `${flag}: unknown option` : rest.length ? `${rest[0]}: ${rest[0] === '--expectations' ? 'needs one file' : 'unknown argument'}` : 'No eval dir.'}\n\n${USAGE}`);
		return 2;
	}
	let replaced: RawExpectation[] | undefined;
	if (option) {
		try {
			const raw = JSON.parse(readFileSync(option, 'utf8'));
			parseExpectations(raw, option);
			replaced = raw;
		} catch (error) {
			console.error(`${option}: ${error instanceof SyntaxError ? 'not valid JSON' : (error as Error).message}`);
			return 2;
		}
	}
	const evalDir = resolve(flag);
	if (!existsSync(join(evalDir, 'eval.json'))) {
		console.error(`No eval.json in ${evalDir}.\n\n${USAGE}`);
		return 2;
	}
	const ev = JSON.parse(readFileSync(join(evalDir, 'eval.json'), 'utf8')) as SavedEval;
	if (replaced && ev.spec) ev.spec.expectations = replaced;
	const spec = { task: { repo: ev.spec?.task?.repo ?? '' }, expectations: ev.spec?.expectations, fileExpectations: ev.spec?.fileExpectations } as Parameters<typeof rulesOf>[0];
	let updated = 0;
	let missing = 0;
	for (const record of ev.runs) {
		if (record.status === 'skipped' || !record.metrics) continue;
		// A cached run has its files in the eval that ran it.
		const transcript = record.cached ? join(dirname(evalDir), record.cached.evalId, 'runs', record.cached.id, 'transcript.jsonl') : join(evalDir, 'runs', record.id, 'transcript.jsonl');
		if (!existsSync(transcript)) {
			missing++;
			continue;
		}
		const { metrics, steps, trajectory } = behaviorFiles(transcript, ev.spec?.commands);
		for (const key of BEHAVIOR_KEYS) delete record.metrics[key];
		Object.assign(record.metrics, metrics);
		record.steps = steps;
		const patch = join(dirname(transcript), 'diff.patch');
		const config = ev.spec?.configs?.find((entry) => entry.name === record.config) ?? {};
		const verdicts = verdictsOf(rulesOf(spec, config), { trajectory, metrics: record.metrics, patch: existsSync(patch) ? readFileSync(patch, 'utf8') : '', unknown: record.unknown });
		if (verdicts) record.expectations = verdicts;
		else delete record.expectations;
		updated++;
	}
	const configs = ev.configs ?? [];
	const stats = aggregate(ev.runs, configs.map((config) => config.name));
	for (const config of configs) {
		config.metrics = stats[config.name].metrics;
		if (stats[config.name].expectations) config.expectations = stats[config.name].expectations;
		else delete config.expectations;
	}
	// A new file, then a rename: a reader never sees half an eval.json.
	const temporary = join(evalDir, `eval.json.${process.pid}.tmp`);
	writeFileSync(temporary, JSON.stringify(ev));
	renameSync(temporary, join(evalDir, 'eval.json'));
	console.log(`${updated} runs updated${missing ? `, ${missing} without a transcript` : ''}.`);
	return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
