// How many tests the acceptance command passed, from the summary of its test runner. A binary pass hides how close a
// run came: 19 tests of 21 and 10 of 21 are both a failure. Reads vitest, node:test (spec and TAP reporters) and jest.
// Returns undefined when no summary is found: a check that is not a test run, or a test file that did not load.
export type TestCount = { passed: number; total: number };

// Colors and cursor moves of a terminal reporter.
const ANSI = /\u001b\[[0-9;?]*[A-Za-z]/g;

export function countTests(output: string): TestCount | undefined {
	const text = output.replace(ANSI, '');
	let found: TestCount | undefined;
	const keep = (passed: number, total: number) => {
		if (total > 0 && passed <= total) found = { passed, total };
	};
	// vitest: "Tests  4 failed | 17 passed (21)". The last summary wins: a command can run several suites.
	for (const match of text.matchAll(/^\s*Tests\s+([^\n(]*?)\s*\((\d+)\)\s*$/gm)) {
		const passed = /(\d+) passed/.exec(match[1]);
		keep(passed ? Number(passed[1]) : 0, Number(match[2]));
	}
	if (found) return found;
	// jest: "Tests:       1 failed, 5 passed, 6 total".
	for (const match of text.matchAll(/^\s*Tests:\s+([^\n]*?)(\d+) total\s*$/gm)) {
		const passed = /(\d+) passed/.exec(match[1]);
		keep(passed ? Number(passed[1]) : 0, Number(match[2]));
	}
	if (found) return found;
	// node:test: "ℹ tests 21" then "ℹ pass 19" (spec reporter), or "# tests 21" and "# pass 19" (TAP).
	for (const match of text.matchAll(/^[ℹ#] tests (\d+)\s*\n(?:[ℹ#] \w+ \d+\s*\n)*?[ℹ#] pass (\d+)\s*$/gm)) keep(Number(match[2]), Number(match[1]));
	return found;
}

// A test name is text of the agent or of its tests. It goes to eval.json and to the page: no control character, a bound.
const MAX_NAMES = 50;
const MAX_NAME = 300;
const clean = (name: string) => name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim().slice(0, MAX_NAME);

// " FAIL  |project| file > suite > name", and " FAIL  file [ file ]" for a file that does not load. A FAIL line of jest
// names a file only, so it has neither form.
function vitestName(line: string): string | undefined {
	const text = /^\s*FAIL\s+(?:\|[^|]{1,100}\|\s+)?(\S.*)$/.exec(line)?.[1];
	if (!text) return undefined;
	const end = text.indexOf(' > ');
	// `file:line` or `file:line:column`, from the option `includeTaskLocation` of vitest.
	if (end > 0) return text.slice(0, end).replace(/:\d+(?::\d+)?$/, '') + text.slice(end);
	const at = text.indexOf(' [ ');
	return at > 0 && text.trimEnd().endsWith(' ]') ? text.slice(0, at) : undefined;
}

// The failed line of a TAP report, without a suite that only holds failed tests, and without a TODO or a SKIP test.
function tapName(lines: string[], index: number): string | undefined {
	const match = /^( *)not ok \d+ - (.+)$/.exec(lines[index]);
	if (!match || / # (?:TODO|SKIP)\b/.test(match[2])) return undefined;
	const [, indent, name] = match;
	// The type of the failure is at the top of the YAML block. The bound keeps the search linear: the block may never end.
	for (let next = index + 1; next < Math.min(lines.length, index + 30); next++) {
		if (!lines[next].startsWith(`${indent}  `) || lines[next] === `${indent}  ...`) break;
		if (lines[next] === `${indent}  failureType: 'subtestsFailed'`) return undefined;
	}
	return name.replace(/\\([#\\])/g, '$1');
}

function parsedNames(lines: string[]): string[] {
	const vitest = lines.map(vitestName).filter((name) => name !== undefined);
	if (vitest.length > 0) return vitest;
	// node:test, spec reporter: the summary names the place of each failed test on the line before it.
	const spec = lines.flatMap((line, index) => {
		const name = /^✖ (.+) \([\d.]+ms\)$/.exec(line)?.[1];
		const file = name && index > 0 ? /^test at (.+):\d+:\d+$/.exec(lines[index - 1])?.[1] : undefined;
		return file === undefined ? [] : [`${file} > ${name}`];
	});
	if (spec.length > 0) return spec;
	return lines.map((_, index) => tapName(lines, index)).filter((name) => name !== undefined);
}

// The names of the failing tests. Reads vitest and node:test (spec and TAP reporters). `pattern` reads another runner: it
// replaces them, and its first group is the name. Undefined when no name is found.
export function failedTests(output: string, pattern?: string): string[] | undefined {
	const text = output.replace(ANSI, '');
	// A line of a test is short. The bound keeps the search linear in the output.
	const found = pattern === undefined ? parsedNames(text.split(/\r?\n/).map((line) => line.slice(0, 2000))) : [...text.matchAll(new RegExp(pattern, 'gm'))].map((match) => match[1] ?? '');
	const names = [...new Set(found.map(clean))].filter(Boolean).slice(0, MAX_NAMES);
	return names.length > 0 ? names : undefined;
}
