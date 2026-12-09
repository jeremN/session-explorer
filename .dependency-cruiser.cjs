// Import rules. `pnpm deps` checks them. A known violation is in .dependency-cruiser-known-violations.json: it does not
// fail the check, but a new one does. Fix a known violation, then run `pnpm deps:baseline` to remove it from the file.
/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
	forbidden: [
		{
			name: 'no-cycle',
			severity: 'error',
			comment: 'A cycle makes two modules one: neither one can change or load alone.',
			from: {},
			to: { circular: true }
		},
		{
			name: 'core-imports-no-tool',
			severity: 'error',
			comment: 'core/ holds what every tool shares. It imports only core/, node: and zod.',
			from: { path: '^core/' },
			to: { path: '^(?!core/)', pathNot: '/zod@[0-9]|^node_modules/zod/', dependencyTypes: ['local', 'npm', 'npm-dev', 'npm-optional', 'npm-peer', 'npm-no-pkg', 'npm-unknown'] }
		},
		{
			name: 'readers-import-no-analysis',
			severity: 'error',
			comment: 'readers/ turns the files of an agent into rows. The analysis (tracer, explorer, runner, heartbeat) reads the rows.',
			from: { path: '^readers/', pathNot: '\\.test\\.ts$' },
			to: { path: '^(context-tracer|session-explorer|eval-runner|hook-heartbeat|cache-warn)/' }
		},
		{
			name: 'explorer-imports-no-runner',
			severity: 'error',
			comment: 'eval-runner uses the analysis of session-explorer. The reverse makes the two tools one. Known: launcher.ts, the launch page of the evals.',
			from: { path: '^session-explorer/', pathNot: '\\.test\\.ts$' },
			to: { path: '^eval-runner/' }
		},
		{
			name: 'no-test-import',
			severity: 'error',
			comment: 'Code does not import a test file.',
			from: { pathNot: '\\.test\\.ts$' },
			to: { path: '\\.test\\.ts$' }
		},
		{
			name: 'no-runtime-package',
			severity: 'error',
			comment: 'The only runtime dependency is zod, for the schemas. A package from devDependencies is for the development tools only.',
			from: { pathNot: '\\.test\\.ts$' },
			to: { dependencyTypes: ['npm', 'npm-dev', 'npm-optional', 'npm-peer', 'npm-no-pkg', 'npm-unknown'], pathNot: '/zod@[0-9]|^node_modules/zod/' }
		},
		{
			name: 'no-unresolvable',
			severity: 'error',
			comment: 'An import that resolves to no file.',
			from: {},
			to: { couldNotResolve: true }
		}
	],
	options: {
		doNotFollow: { path: 'node_modules' },
		exclude: { path: '(^|/)out/' },
		tsPreCompilationDeps: true,
		tsConfig: { fileName: 'tsconfig.json' },
		enhancedResolveOptions: { exportsFields: ['exports'], conditionNames: ['import', 'node', 'default'], extensions: ['.ts', '.mjs', '.js', '.d.mts'] }
	}
};
