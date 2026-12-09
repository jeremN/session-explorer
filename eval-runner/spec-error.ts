// An invalid spec, config or argument: the runner exits with code 2.
export class SpecError extends Error {
	exitCode = 2;
}
