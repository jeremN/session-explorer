import assert from 'node:assert/strict';
import { test } from 'node:test';

import { countTests, failedTests } from './testcount.ts';

test('countTests reads the vitest summary, with or without failures, and through colors', () => {
	assert.deepEqual(countTests(' Test Files  1 failed (1)\n      Tests  4 failed | 17 passed (21)\n   Start at  10:00:00\n'), { passed: 17, total: 21 });
	assert.deepEqual(countTests('      Tests  54 passed (54)\n'), { passed: 54, total: 54 });
	assert.deepEqual(countTests('      Tests  3 failed | 1 skipped | 17 passed (21)\n'), { passed: 17, total: 21 });
	assert.deepEqual(countTests('\u001b[2m      Tests \u001b[22m \u001b[1m\u001b[31m2 failed\u001b[39m\u001b[22m\u001b[2m | \u001b[22m\u001b[1m\u001b[32m19 passed\u001b[39m\u001b[22m\u001b[90m (21)\u001b[39m\n'), { passed: 19, total: 21 });
	assert.deepEqual(countTests('      Tests  21 failed (21)\n'), { passed: 0, total: 21 });
});

test('countTests reads jest and node:test, and keeps the last summary', () => {
	assert.deepEqual(countTests('Tests:       1 failed, 5 passed, 6 total\n'), { passed: 5, total: 6 });
	assert.deepEqual(countTests('ℹ tests 266\nℹ suites 0\nℹ pass 265\nℹ fail 1\n'), { passed: 265, total: 266 });
	assert.deepEqual(countTests('# tests 2\n# suites 0\n# pass 2\n# fail 0\n'), { passed: 2, total: 2 });
	assert.deepEqual(countTests('      Tests  2 passed (2)\n...\n      Tests  1 failed | 4 passed (5)\n'), { passed: 4, total: 5 });
});

test('countTests gives nothing when there is no test summary', () => {
	assert.equal(countTests('exit codes: 56 6\n'), undefined);
	assert.equal(countTests(' Test Files  1 failed (1)\n      Tests  no tests\n'), undefined);
	assert.equal(countTests(''), undefined);
});

const VITEST = ` ❯ test/price.test.ts (3 tests | 2 failed) 12ms
     × formats cents 3ms
     × rounds 2ms
⎯⎯⎯⎯⎯⎯⎯ Failed Tests 2 ⎯⎯⎯⎯⎯⎯⎯

 FAIL  test/price.test.ts > price > formats cents
AssertionError: expected '1' to be '1.00'
 FAIL  |web| test/price.test.ts > price > rounds
 FAIL  |web| test/price.test.ts > price > rounds
 FAIL  test/gone.test.ts [ test/gone.test.ts ]
Error: Cannot find module './gone'

 Test Files  2 failed (2)
      Tests  2 failed | 1 passed (3)
`;
const SPEC = `✖ top fails (hard) (1.197291ms)
✔ ok one (0.09ms)
⚠ todo fails (0.54ms) # TODO
▶ group
  ✖ inner fails (0.24ms)
✖ group (0.5ms)
ℹ tests 4
ℹ suites 1
ℹ pass 1
ℹ fail 2

✖ failing tests:

test at a.test.mjs:2:1
✖ top fails (hard) (1.197291ms)
  AssertionError: no

test at a.test.mjs:4:1
⚠ todo fails (0.54ms) # TODO
  AssertionError: no

test at a.test.mjs:5:23
✖ inner fails (0.24ms)
  AssertionError: no
`;
const TAP = `TAP version 13
# Subtest: top fails
not ok 1 - top fails
  ---
  duration_ms: 1.1
  failureType: 'testCodeFailure'
  ...
not ok 2 - later # TODO
  ---
  failureType: 'testCodeFailure'
  ...
not ok 3 - other system # SKIP
# Subtest: group
    # Subtest: child \\# hash
    not ok 1 - child \\# hash
      ---
      failureType: 'testCodeFailure'
      ...
    1..1
not ok 4 - group
  ---
  failureType: 'subtestsFailed'
  ...
# tests 3
# pass 0
`;

test('failedTests reads vitest: each test once, the file that does not load, through colors', () => {
	assert.deepEqual(failedTests(VITEST), ['test/price.test.ts > price > formats cents', 'test/price.test.ts > price > rounds', 'test/gone.test.ts']);
	assert.deepEqual(failedTests('\u001b[41m\u001b[1m FAIL \u001b[22m\u001b[49m a.test.ts\u001b[2m > \u001b[22mone\n'), ['a.test.ts > one']);
	// `includeTaskLocation` adds the line and the column. The same test has one name in each environment.
	assert.deepEqual(failedTests(' FAIL  |web| src/(a b)/x.test.ts:61 > one > at 10:30 > two\n FAIL  y.test.ts:27:2 > three\n'), ['src/(a b)/x.test.ts > one > at 10:30 > two', 'y.test.ts > three']);
	// A jest FAIL line names a file, not a test.
	assert.equal(failedTests(' FAIL src/a.test.js\n  ● one › two\n'), undefined);
});

test('failedTests reads node:test in both reporters, without the suites, the TODO and the SKIP tests', () => {
	assert.deepEqual(failedTests(SPEC), ['a.test.mjs > top fails (hard)', 'a.test.mjs > inner fails']);
	assert.deepEqual(failedTests(TAP), ['top fails', 'child # hash']);
	// Never more failures than the summary counts, on the same output.
	const { passed, total } = countTests(SPEC)!;
	assert.ok(failedTests(SPEC)!.length <= total - passed);
});

test('failedTests takes the first group of a pattern in place of the parsers', () => {
	assert.deepEqual(failedTests('--- FAIL: TestOne (0.00s)\n--- FAIL: TestTwo (0.00s)\n', '^--- FAIL: (\\S+)'), ['TestOne', 'TestTwo']);
	assert.equal(failedTests(VITEST, '^nothing (x)'), undefined);
	// An empty match ends, and an unused group gives no name.
	assert.equal(failedTests('abc', '(x)?'), undefined);
});

test('failedTests gives nothing without a failing test, and bounds and cleans the names', () => {
	assert.equal(failedTests('exit 1\n'), undefined);
	assert.equal(failedTests('      Tests  2 passed (2)\n'), undefined);
	const many = Array.from({ length: 80 }, (_, index) => ` FAIL  a.test.ts > t${index}`).join('\n');
	assert.equal(failedTests(many)!.length, 50);
	const [name] = failedTests(` FAIL  a.test.ts > x\u0007\u009b${'y'.repeat(400)}\n`)!;
	assert.equal(name.length, 300);
	assert.doesNotMatch(name, /[\u0000-\u001f\u007f-\u009f]/);
});

test('failedTests stays fast on a long line', () => {
	const started = Date.now();
	failedTests(`${'test at '.repeat(40_000)}\n${'not ok '.repeat(40_000)}\n FAIL  ${'> '.repeat(100_000)}`);
	// A YAML block that never ends, and a block that holds only new failures.
	failedTests('not ok 1 - a\n  ---\n'.repeat(60_000));
	failedTests(`not ok 1 - a\n  ---\n${'  not ok 1 - a\n    ---\n'.repeat(60_000)}`);
	failedTests(` FAIL  a.test.ts > t\n`.repeat(100_000));
	assert.ok(Date.now() - started < 2000);
});
