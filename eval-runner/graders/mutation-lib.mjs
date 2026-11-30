// The pure parts of the mutation grader (mutation.mjs): which lines the agent added, which files Stryker mutates, and
// which mutants become findings.

// Added line numbers (in the new file) per changed file. Walks both hunk counts, so a deleted line never ends a hunk
// early. A deleted file is left out.
export function addedLines(patch) {
	const files = new Map();
	let current;
	let oldLeft = 0;
	let newLeft = 0;
	let line = 0;
	for (const text of patch.split('\n')) {
		if (oldLeft > 0 || newLeft > 0) {
			if (text.startsWith('\\')) continue;
			if (text.startsWith('+')) {
				current?.add(line);
				line += 1;
				newLeft -= 1;
			} else if (text.startsWith('-')) oldLeft -= 1;
			else {
				line += 1;
				oldLeft -= 1;
				newLeft -= 1;
			}
			continue;
		}
		const header = /^diff --git a\/.*? b\/(.*)$/.exec(text);
		if (header) {
			current = new Set();
			files.set(header[1].replace(/^"|"$/g, ''), current);
			continue;
		}
		if (text.startsWith('deleted file mode') && current) {
			for (const [name, set] of files) if (set === current) files.delete(name);
			current = undefined;
			continue;
		}
		const hunk = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(text);
		if (hunk) {
			oldLeft = hunk[1] === undefined ? 1 : Number(hunk[1]);
			line = Number(hunk[2]);
			newLeft = hunk[3] === undefined ? 1 : Number(hunk[3]);
		}
	}
	return files;
}

// Sorted line ranges [first, last], merged when adjacent.
export function lineRanges(lines) {
	const merged = [];
	for (const n of [...lines].sort((a, b) => a - b)) {
		const last = merged[merged.length - 1];
		if (last && n <= last[1] + 1) last[1] = n;
		else merged.push([n, n]);
	}
	return merged;
}

// The path of a repository file relative to the package folder, or undefined when the file is outside it.
export function inPackage(file, pkg) {
	if (pkg === '.' || pkg === '') return file;
	return file.startsWith(`${pkg}/`) ? file.slice(pkg.length + 1) : undefined;
}

// The agent tests (repository paths) and the Stryker `mutate` entries (package paths with line ranges). `source` and
// `exclude` test the path relative to the package, `test` the file name.
export function selectFiles(added, { pkg, source, exclude, test }) {
	const tests = [];
	const mutate = [];
	for (const [file, lines] of added) {
		const relative = inPackage(file, pkg);
		if (relative === undefined) continue;
		if (test.test(file)) tests.push(file);
		else if (lines.size > 0 && source.test(relative) && !exclude?.test(relative)) mutate.push(...lineRanges(lines).map(([a, b]) => `${relative}:${a}-${b}`));
	}
	return { tests, mutate };
}

// One finding per mutant that survived or that no test covers, on a line the agent added. The report paths are
// relative to the package. `counts` holds the status of every mutant on an added line.
export function findingsOf(report, added, pkg) {
	const counts = {};
	const findings = [];
	for (const [path, data] of Object.entries(report.files ?? {})) {
		const file = pkg === '.' || pkg === '' ? path : `${pkg}/${path}`;
		const lines = added.get(file);
		for (const mutant of data.mutants ?? []) {
			const line = mutant.location.start.line;
			if (!lines?.has(line)) continue;
			counts[mutant.status] = (counts[mutant.status] ?? 0) + 1;
			if (mutant.status !== 'Survived' && mutant.status !== 'NoCoverage') continue;
			const replacement = String(mutant.replacement ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
			findings.push({
				severity: 'important',
				rule: mutant.status === 'Survived' ? 'surviving mutant' : 'no coverage',
				file,
				line,
				summary: `${mutant.mutatorName}${replacement ? ` -> ${replacement}` : ''}${mutant.status === 'NoCoverage' ? ' (no test runs this line)' : ''}`
			});
		}
	}
	return { findings, counts };
}
