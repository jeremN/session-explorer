import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import { LaunchError } from './launcher.ts';
import { createRechecker, infraRuns } from './rechecker.ts';

const root = mkdtempSync(join(tmpdir(), 'rechecker-'));
after(() => rmSync(root, { recursive: true, force: true }));

// A stand-in for eval-runner/recheck.ts: it prints its arguments, then waits for the file `go` before it exits.
const script = join(root, 'fake-recheck.ts');
writeFileSync(
	script,
	`import { existsSync } from 'node:fs';
console.log('args ' + process.argv.slice(2).join(' '));
const go = ${JSON.stringify(join(root, 'go'))};
const wait = () => (existsSync(go) ? process.exit(Number(process.env.FAKE_CODE ?? 0)) : setTimeout(wait, 10));
wait();
`
);
const evalWith = (name: string, runs: unknown) => {
	const dir = join(root, name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, 'eval.json'), JSON.stringify({ runs }));
	return dir;
};
const until = async (what: () => boolean) => {
	for (let turn = 0; turn < 400; turn++) {
		if (what()) return;
		await new Promise((wake) => setTimeout(wake, 25));
	}
	assert.fail('the wait is over');
};
const status = (code: number) => (error: unknown) => error instanceof LaunchError && error.status === code;

test('infraRuns: the runs whose check failed for an infra reason, not the ones that never ran', () => {
	const runs = [
		{ id: 'a', status: 'ok', acceptance: { infra: true } },
		{ id: 'b', status: 'ok', acceptance: { passed: false } },
		{ id: 'c', status: 'error', acceptance: { infra: true } },
		{ id: 'd', status: 'skipped', acceptance: { infra: true } },
		{ id: 'e', status: 'interrupted', acceptance: { infra: true } },
		{ id: 1, status: 'ok', acceptance: { infra: true } },
		null
	];
	assert.deepEqual(infraRuns(runs), ['a', 'c']);
	assert.deepEqual(infraRuns(undefined), []);
});

test('start runs the recheck on the infra runs only; the state follows it to its end, and a second start waits', async () => {
	rmSync(join(root, 'go'), { force: true });
	const folder = evalWith('one', [{ id: 'base-1', status: 'ok', acceptance: { infra: true } }, { id: 'base-2', status: 'ok', acceptance: { passed: true } }, { id: 'base-3', status: 'ok', acceptance: { infra: true } }]);
	const rechecker = createRechecker({ busy: () => false, script });
	assert.deepEqual(await rechecker.start(folder, 'campaigns/c/one'), { runs: ['base-1', 'base-3'] });
	assert.deepEqual([rechecker.current().running, rechecker.current().eval], [true, 'campaigns/c/one']);
	await assert.rejects(rechecker.start(folder, 'campaigns/c/one'), status(409));
	await until(() => rechecker.current().log.length > 0);
	assert.deepEqual(rechecker.current().log, [`args ${folder} --runs base-1,base-3`]);
	writeFileSync(join(root, 'go'), '');
	await until(() => !rechecker.current().running);
	assert.equal(rechecker.current().exitCode, 0);
});

test('start is refused while a campaign runs, with no infra run, or with no readable eval.json', async () => {
	const folder = evalWith('two', [{ id: 'r', status: 'ok', acceptance: { infra: true } }]);
	await assert.rejects(createRechecker({ busy: () => true, script }).start(folder, 'two'), status(409));
	const idle = createRechecker({ busy: () => false, script });
	await assert.rejects(idle.start(evalWith('three', [{ id: 'r', status: 'ok', acceptance: { passed: false } }]), 'three'), status(400));
	await assert.rejects(idle.start(join(root, 'none'), 'none'), status(400));
	assert.equal(idle.current().running, false);
});
